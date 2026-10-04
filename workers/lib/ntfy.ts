// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * ntfy push notifications for new mail: the phone app's channel beside web
 * push (workers/lib/webpush.ts).
 *
 * One message per non-spam arrival goes to every registered topic whose
 * `mailbox_ids` matches the arrival's mailbox — `"all"` or a list that
 * contains it. Topics are deployment-level admin state in a single R2 object
 * at config/ntfy-topics.json, like config/app-tokens.json:
 *
 *     { topics: [{ id, url, name, mailbox_ids, created_at, last_ok_at }] }
 *
 * The operator registers a topic URL — the URL their phone's ntfy app
 * subscribes to — through the scoped surface's push-topic tools. The URL is
 * validated at register time with the shared SSRF guard
 * (workers/lib/ssrf-guard.ts), the normalized href is what is stored, and
 * the send goes through the same guard. No message content beyond the
 * envelope ever travels: the `Title` header is the sender, the request body
 * is the subject clamped to PUSH_SUBJECT_MAX_LENGTH characters, and the
 * `Click` header is the app's deep link for the message. A message body is
 * never carried.
 *
 * Delivery is best-effort by design, mirroring the web-push notifier:
 *   - Notification only. Nothing here sends, replies or forwards mail; the
 *     only outbound request is the POST to the operator's topic URL.
 *   - Failures never affect mail delivery: every error is logged and
 *     reported, and `notifyNtfy` never rejects, so callers can hand it
 *     straight to `ctx.waitUntil`.
 *   - A muted thread is skipped: when the notification carries a threadId
 *     and its mailbox has muted it (MailboxDO.isThreadMuted), nothing is
 *     sent and one line is logged. That check fails OPEN — a lookup failure
 *     is logged and the fan-out continues, because a notification is not a
 *     guardrail and a broken mute table must never silence mail.
 *   - The topic fetch is injectable (`fetchImpl`), so tests can assert the
 *     exact request without a network. Requests go through the SSRF guard:
 *     https only, no redirects, response body never read.
 *   - A successful delivery records `last_ok_at` on the topic, best-effort
 *     and only when that stamp is at least a minute stale, so a hot topic
 *     does not rewrite the object on every arrival; a failed bookkeeping
 *     write is logged and never fails the send.
 *
 * Every mutation is a read-modify-write of that one R2 object and last write
 * wins — fine for the admin surface this serves (single-operator, behind
 * Cloudflare Access), but not a pattern to copy for concurrent writers.
 */

import { checkOutboundUrl, guardedFetch } from "./ssrf-guard";
import { getMailboxStub } from "./email-helpers";
import { PUSH_SUBJECT_MAX_LENGTH } from "./webpush";
import type { Env } from "../types";

/** Keep this key outside the `mailboxes/` prefix so it isn't a mailbox. */
export const NTFY_TOPICS_KEY = "config/ntfy-topics.json";

/** How many topics one deployment keeps; registration refuses past this. */
export const MAX_NTFY_TOPICS = 20;

/** Longest accepted topic name, trimmed. */
export const NTFY_TOPIC_NAME_MAX_LENGTH = 80;

/** How stale `last_ok_at` must be before a delivery rewrites it. */
const NTFY_LAST_OK_REFRESH_MS = 60_000;

/** The title a test notification carries; plain ASCII, ByteString-safe. */
const NTFY_TEST_TITLE = "Agentic Inbox test";

/** The body a test notification carries. */
const NTFY_TEST_BODY = "This is a test notification.";

/** One stored ntfy topic, exactly as config/ntfy-topics.json holds it. */
export interface NtfyTopic {
	id: string;
	/** Normalized https URL the Worker POSTs notifications to. */
	url: string;
	/** Operator label, trimmed to at most NTFY_TOPIC_NAME_MAX_LENGTH chars; null when unnamed. */
	name: string | null;
	/** "all" or the mailbox ids this topic receives notifications for. */
	mailbox_ids: "all" | string[];
	created_at: string;
	/** When the last notification delivery was accepted; null until then. */
	last_ok_at: string | null;
}

/**
 * A registration as the scoped surface accepts it, before normalization.
 * Fields are typed `unknown` on purpose: the normalizers here are the
 * validators, so a caller can hand over a parsed JSON body without
 * pre-checking its shape.
 */
export interface NtfyTopicInput {
	url?: unknown;
	name?: unknown;
	mailboxIds?: unknown;
}

/** registerNtfyTopic's answer: the stored row, or a refusal message. */
export type NtfyRegisterResult = { topic: NtfyTopic } | { error: string };

/** A send's outcome: the status, or a failure reason. */
export type NtfyTestResult =
	| { ok: true; status: number }
	| { ok: false; status: number | null; error: string };

/** One arrival's fan-out outcome; logged by the caller and ignored by mail delivery. */
export interface NtfyNotifyResult {
	/** How many topics the arrival fanned out to (0 when none matched). */
	attempted: number;
	delivered: number;
	failed: number;
	/**
	 * True when nothing was attempted: no topic matched the mailbox, the
	 * thread was muted, or the fan-out failed before sending.
	 */
	skipped: boolean;
}

/** Canonical stored topic name: trimmed; null when absent or empty. */
function normalizeNtfyTopicName(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const name = value.trim();
	return name || null;
}

/**
 * Canonical mailbox selection: "all" or a deduplicated list of non-empty
 * ids; anything else — an empty list included — is unusable.
 */
function normalizeNtfyMailboxIds(value: unknown): "all" | string[] | null {
	if (value === "all") return "all";
	if (!Array.isArray(value)) return null;
	const ids = value
		.filter((id): id is string => typeof id === "string")
		.map((id) => id.trim())
		.filter(Boolean);
	const unique = [...new Set(ids)];
	return unique.length > 0 ? unique : null;
}

/**
 * One stored entry, or null when the row is not a complete stored topic. A
 * malformed row is dropped rather than guessed at, so a hand-edited object
 * cannot smuggle half a topic into the fan-out.
 */
function parseStoredNtfyTopic(value: unknown): NtfyTopic | null {
	if (value === null || typeof value !== "object") return null;
	const row = value as Record<string, unknown>;
	const id = typeof row["id"] === "string" ? row["id"] : "";
	const url = typeof row["url"] === "string" ? row["url"].trim() : "";
	const mailboxIds = normalizeNtfyMailboxIds(row["mailbox_ids"]);
	const createdAt = typeof row["created_at"] === "string" ? row["created_at"] : "";
	if (!id || !url || mailboxIds === null || !createdAt) return null;
	return {
		id,
		url,
		name: normalizeNtfyTopicName(row["name"]),
		mailbox_ids: mailboxIds,
		created_at: createdAt,
		last_ok_at: typeof row["last_ok_at"] === "string" ? row["last_ok_at"] : null,
	};
}

/**
 * The list order both the store and the scoped surface read in: newest first
 * by created_at, id (ascending) breaking a tie — the same order as the app
 * token list (workers/lib/app-tokens.ts), with plain string comparison so
 * ISO timestamps and UUIDs sort byte-for-byte like SQLite sorts them.
 */
function compareNtfyTopics(a: NtfyTopic, b: NtfyTopic): number {
	if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
	if (a.id === b.id) return 0;
	return a.id < b.id ? -1 : 1;
}

/**
 * Every stored topic. An absent, unparseable or malformed object answers an
 * empty list rather than throwing: topic administration must not be able to
 * take the app down, and the next register repairs the object.
 */
async function readStoredNtfyTopics(bucket: R2Bucket): Promise<NtfyTopic[]> {
	const object = await bucket.get(NTFY_TOPICS_KEY);
	if (!object) return [];
	let raw: unknown;
	try {
		raw = await object.json();
	} catch {
		return [];
	}
	if (raw === null || typeof raw !== "object") return [];
	const rows: unknown = (raw as { topics?: unknown }).topics;
	if (!Array.isArray(rows)) return [];
	const entries: unknown[] = rows;
	return entries
		.map((row) => parseStoredNtfyTopic(row))
		.filter((row): row is NtfyTopic => row !== null)
		.sort(compareNtfyTopics);
}

/**
 * The deployment's ntfy topics, newest first. An absent or corrupt settings
 * object answers an empty list (see readStoredNtfyTopics), which is what
 * makes the notification fan-out a clean no-op until a topic is registered.
 */
export async function listNtfyTopics(env: Env): Promise<NtfyTopic[]> {
	return readStoredNtfyTopics(env.BUCKET);
}

/**
 * Register one ntfy topic, or refresh an existing one.
 *
 * The URL is validated with the shared SSRF guard and the normalized href is
 * stored; an unusable URL is refused with the guard's own reason, never
 * stored. Re-registering the same URL (upsert by url) is the same topic: its
 * id and created_at are kept, its mailbox_ids are unioned ("all" absorbing
 * either side), and its name is refreshed when the new registration carries
 * one — an absent name never erases the stored label. A deployment already
 * holding MAX_NTFY_TOPICS topics refuses a NEW one — topics are kept until
 * unregistered, never pruned, so a runaway caller cannot grow the store
 * without limit. Returns the stored row, or a refusal message the scoped
 * surface answers as a 400.
 */
export async function registerNtfyTopic(
	env: Env,
	input: NtfyTopicInput | null,
): Promise<NtfyRegisterResult> {
	const rawUrl = typeof input?.url === "string" ? input.url.trim() : "";
	const checked = checkOutboundUrl(rawUrl);
	if (typeof checked === "string") {
		return { error: `Invalid ntfy topic URL: ${checked}` };
	}

	const name = normalizeNtfyTopicName(input?.name);
	if (name !== null && name.length > NTFY_TOPIC_NAME_MAX_LENGTH) {
		return {
			error: `Topic name must be ${NTFY_TOPIC_NAME_MAX_LENGTH} characters or fewer`,
		};
	}

	const mailboxIds = normalizeNtfyMailboxIds(input?.mailboxIds);
	if (mailboxIds === null) {
		return { error: 'mailboxIds must be "all" or a list of mailbox ids' };
	}

	const stored = await readStoredNtfyTopics(env.BUCKET);
	const existing = stored.find((row) => row.url === checked.href);
	if (existing) {
		const mailboxIdsUnion: "all" | string[] =
			mailboxIds === "all" || existing.mailbox_ids === "all"
				? "all"
				: [...new Set([...existing.mailbox_ids, ...mailboxIds])];
		const updated: NtfyTopic = {
			...existing,
			name: name ?? existing.name,
			mailbox_ids: mailboxIdsUnion,
		};
		const next = stored.map((row) => (row.id === existing.id ? updated : row));
		await env.BUCKET.put(NTFY_TOPICS_KEY, JSON.stringify({ topics: next }));
		return { topic: updated };
	}

	if (stored.length >= MAX_NTFY_TOPICS) {
		return {
			error: `Too many ntfy topics: at most ${MAX_NTFY_TOPICS} are kept. Unregister one first.`,
		};
	}

	const topic: NtfyTopic = {
		id: crypto.randomUUID(),
		url: checked.href,
		name,
		mailbox_ids: mailboxIds,
		created_at: new Date().toISOString(),
		last_ok_at: null,
	};
	await env.BUCKET.put(
		NTFY_TOPICS_KEY,
		JSON.stringify({ topics: [...stored, topic] }),
	);
	return { topic };
}

/**
 * Unregister one ntfy topic. Returns false when the id is unknown; nothing
 * else is touched, and the topic stops receiving notifications immediately.
 */
export async function unregisterNtfyTopic(
	env: Env,
	id: string,
): Promise<boolean> {
	const stored = await readStoredNtfyTopics(env.BUCKET);
	const remaining = stored.filter((row) => row.id !== id);
	if (remaining.length === stored.length) return false;
	await env.BUCKET.put(NTFY_TOPICS_KEY, JSON.stringify({ topics: remaining }));
	return true;
}

/**
 * Record a delivery on a topic's `last_ok_at`, best-effort: the write only
 * happens when the stamp is unset or at least a minute old (an unparseable
 * stamp counts as stale), and any failure is logged and swallowed — a
 * bookkeeping write must never fail the notification it records. Mirrors the
 * app-token store's last_used_at bump (workers/lib/app-tokens.ts).
 */
async function bumpNtfyTopicOk(env: Env, topicId: string): Promise<void> {
	try {
		const stored = await readStoredNtfyTopics(env.BUCKET);
		const topic = stored.find((row) => row.id === topicId);
		if (!topic) return;
		const lastOkMs =
			topic.last_ok_at === null ? Number.NaN : Date.parse(topic.last_ok_at);
		const now = Date.now();
		if (
			topic.last_ok_at !== null &&
			Number.isFinite(lastOkMs) &&
			now - lastOkMs < NTFY_LAST_OK_REFRESH_MS
		) {
			return;
		}
		topic.last_ok_at = new Date(now).toISOString();
		await env.BUCKET.put(NTFY_TOPICS_KEY, JSON.stringify({ topics: stored }));
	} catch (error) {
		console.error("[ntfy] could not record last_ok_at:", error);
	}
}

/**
 * Keep a header value ByteString-safe. `fetch` rejects a header value that
 * carries a code point above U+00FF (and the forbidden NUL/CR/LF), and a
 * sender address is attacker-influenced text: everything below the space
 * character (NUL, CR, LF and the rest of the C0 controls) and everything
 * above U+00FF becomes "?". The rest — accented Latin-1 included — passes
 * unchanged.
 */
export function sanitizeNtfyHeaderValue(value: string): string {
	return value.replace(/[^\u0020-\u00FF]/g, "?");
}

/**
 * POST one ntfy request to one topic URL. The fetch goes through the SSRF
 * guard's `guardedFetch` (https only, no redirects, response body never
 * read), with `fetchImpl` injectable so tests can assert the request without
 * a network. Never throws: every failure comes back as a result for the
 * caller to log.
 */
async function sendNtfyRequest(
	url: string,
	headers: Record<string, string>,
	body: string,
	fetchImpl: typeof fetch,
): Promise<NtfyTestResult> {
	try {
		const result = await guardedFetch(
			url,
			{ method: "POST", headers, body },
			fetchImpl,
		);
		if (result.ok) return { ok: true, status: result.status };
		return { ok: false, status: result.status, error: result.error };
	} catch (e) {
		return {
			ok: false,
			status: null,
			error: (e as Error).message || "ntfy request failed",
		};
	}
}

/**
 * Send one test notification to a topic — the scoped surface's
 * test_push_topic. A fixed ASCII title and body (there is no message to open,
 * so no Click header) and the same `Tags: email` the arrival notifications
 * carry, through the same guarded path. A successful send records
 * `last_ok_at` best-effort, so the operator sees the stamp move. Never
 * throws.
 */
export async function sendNtfyTest(
	env: Env,
	topic: NtfyTopic,
	fetchImpl: typeof fetch = fetch,
): Promise<NtfyTestResult> {
	const result = await sendNtfyRequest(
		topic.url,
		{ Title: NTFY_TEST_TITLE, Tags: "email" },
		NTFY_TEST_BODY,
		fetchImpl,
	);
	if (result.ok) {
		await bumpNtfyTopicOk(env, topic.id);
	}
	return result;
}

/**
 * Push one new-mail notification to every registered topic a mailbox
 * matches.
 *
 * Never throws and never rejects: an ntfy failure can never affect mail
 * delivery. Topics are read from the deployment store and filtered to
 * `"all"` or a list containing this mailbox; no matching topic means no
 * fetch at all. A payload naming a muted thread is skipped outright, in one
 * log line; that check fails open, so an unreadable mute table can never
 * silence a notification. `fetchImpl` is injectable for tests.
 */
export async function notifyNtfy(
	env: Env,
	mailboxId: string,
	email: {
		sender: string;
		subject: string;
		threadId?: string | undefined;
		emailId: string;
	},
	fetchImpl: typeof fetch = fetch,
): Promise<NtfyNotifyResult> {
	const skipped: NtfyNotifyResult = {
		attempted: 0,
		delivered: 0,
		failed: 0,
		skipped: true,
	};
	try {
		const topics = (await listNtfyTopics(env)).filter(
			(topic) =>
				topic.mailbox_ids === "all" || topic.mailbox_ids.includes(mailboxId),
		);
		if (topics.length === 0) return skipped;

		// A muted thread never raises a notification. The check fails open: a
		// lookup failure is logged and the fan-out continues, because a
		// notification is not a guardrail and an unreadable mute table must
		// never silence mail.
		if (email.threadId) {
			try {
				const muted = await getMailboxStub(env, mailboxId).isThreadMuted(
					email.threadId,
				);
				if (muted) {
					console.log(`Ntfy skipped for ${mailboxId}: thread muted`);
					return skipped;
				}
			} catch (e) {
				console.error(
					`Ntfy thread-mute check failed for ${mailboxId}; sending anyway:`,
					(e as Error).message,
				);
			}
		}

		const headers = {
			Title: sanitizeNtfyHeaderValue(email.sender),
			Click: `agenticinbox://m/${encodeURIComponent(mailboxId)}/e/${email.emailId}`,
			Tags: "email",
		};
		const body = email.subject.slice(0, PUSH_SUBJECT_MAX_LENGTH);

		let delivered = 0;
		let failed = 0;
		for (const topic of topics) {
			const result = await sendNtfyRequest(topic.url, headers, body, fetchImpl);
			if (result.ok) {
				delivered += 1;
				await bumpNtfyTopicOk(env, topic.id);
				continue;
			}
			failed += 1;
			console.error(
				`Ntfy for ${mailboxId} failed: ${result.error ?? "unknown error"}`,
			);
		}
		console.log(
			`Ntfy fan-out for ${mailboxId}: ${topics.length} topic(s), delivered ${delivered}, failed ${failed}`,
		);
		return { attempted: topics.length, delivered, failed, skipped: false };
	} catch (e) {
		console.error("Ntfy notification failed:", (e as Error).message);
		return skipped;
	}
}
