// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0


/**
 * ntfy tests: the topic store (guarded read, upsert/union, cap, sort), the
 * guarded test send, the notifyNtfy fan-out with its exact request shape,
 * the muted-thread skip and its fail-open path, and the receiveEmail
 * integration — a non-spam arrival fans out, spam and muted threads do not.
 *
 * No ntfy server is ever contacted. The transport takes an injected fetch,
 * and the receiveEmail path is exercised with the isolate's global fetch
 * swapped — the technique tests/push.test.ts uses, because
 * vitest-pool-workers 0.22.0 does not export `fetchMock` from
 * `cloudflare:test`.
 */


import {
	createExecutionContext,
	waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { SPAM_CATEGORY_ID } from "../shared/categories";
import { Folders } from "../shared/folders";
import { receiveEmail, type InboundEmailEvent } from "../workers/index";
import {
	MAX_NTFY_TOPICS,
	NTFY_TOPICS_KEY,
	listNtfyTopics,
	notifyNtfy,
	registerNtfyTopic,
	sendNtfyTest,
	unregisterNtfyTopic,
	type NtfyTopic,
} from "../workers/lib/ntfy";
import { PUSH_SUBJECT_MAX_LENGTH } from "../workers/lib/webpush";
import type { Env } from "../workers/types";


/** The test config needs no ntfy vars; the store is the R2 object. */
const appEnv = env as unknown as Env;

/** Delivery settings that keep the inbound pipeline deterministic (no AI calls). */
const PIPELINE_SETTINGS = { categorization: { enabled: false }, items: { enabled: false } };

/** The thread the muted-thread delivery tests point at. */
const THREAD_ID = "ntfy-thread-1@example.org";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});


function stubFor(mailbox: string) {
	return env.MAILBOX.get(env.MAILBOX.idFromName(mailbox));
}


/** Register the mailbox record the API middleware and the pipeline check. */
async function registerMailbox(mailbox: string, settings: Record<string, unknown> = {}) {
	await env.BUCKET.put(`mailboxes/${mailbox}.json`, JSON.stringify(settings));
}


/** One stored topic row with test-friendly defaults. */
function topicRow(overrides: Partial<NtfyTopic> = {}): NtfyTopic {
	const base: NtfyTopic = {
		id: crypto.randomUUID(),
		url: "https://ntfy.example/topic",
		name: null,
		mailbox_ids: "all",
		created_at: "2026-10-04T00:00:00.000Z",
		last_ok_at: null,
	};
	return Object.assign(base, overrides);
}


/** Write topics straight into the store, the way a hand-edited object looks. */
async function seedTopics(topics: NtfyTopic[]) {
	await env.BUCKET.put(NTFY_TOPICS_KEY, JSON.stringify({ topics }));
}


interface CapturedCall {
	url: string;
	method: string;
	/** The request, cloned at capture time so nothing consumes it. */
	request: Request;
}


/**
 * Swap the isolate's global fetch for a capture stub, so the exact request
 * the notifier builds can be inspected. Every outbound call is recorded; the
 * responder decides what the endpoint "answers".
 */
function captureFetch(
	respond: (request: Request) => Response | Promise<Response>,
): CapturedCall[] {
	const calls: CapturedCall[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = input instanceof Request ? input : new Request(input, init);
		const clone = request.clone();
		calls.push({ url: request.url, method: request.method, request: clone });
		return respond(request);
	}) as typeof fetch;
	return calls;
}


/** The captured calls that went to a topic URL. */
function ntfyCalls(calls: CapturedCall[]): CapturedCall[] {
	return calls.filter((call) => call.url.startsWith("https://ntfy.example/"));
}


// ── The store ──────────────────────────────────────────────────────


describe("ntfy topic store", () => {
	it("answers an empty list for an absent, unparseable or malformed object", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		expect(await listNtfyTopics(appEnv)).toEqual([]);

		await env.BUCKET.put(NTFY_TOPICS_KEY, "{not json");
		expect(await listNtfyTopics(appEnv)).toEqual([]);

		await env.BUCKET.put(NTFY_TOPICS_KEY, JSON.stringify({ topics: "nope" }));
		expect(await listNtfyTopics(appEnv)).toEqual([]);

		await env.BUCKET.put(
			NTFY_TOPICS_KEY,
			JSON.stringify({ topics: [null, 42, { id: "only-an-id" }] }),
		);
		expect(await listNtfyTopics(appEnv)).toEqual([]);
	});

	it("registers a topic with the guard-normalized URL and answers the stored row", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		const result = await registerNtfyTopic(appEnv, {
			url: " https://NTFY.example:443/MyTopic ",
			name: "  Phone  ",
			mailboxIds: ["scoped@example.com"],
		});
		expect("topic" in result).toBe(true);
		const topic = (result as { topic: NtfyTopic }).topic;
		expect(topic.url).toBe("https://ntfy.example/MyTopic");
		expect(topic.name).toBe("Phone");
		expect(topic.mailbox_ids).toEqual(["scoped@example.com"]);
		expect(topic.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(new Date(topic.created_at).toISOString()).toBe(topic.created_at);
		expect(topic.last_ok_at).toBeNull();

		expect(await listNtfyTopics(appEnv)).toEqual([topic]);
	});

	it("refuses an invalid URL or an overlong name with a clear message and stores nothing", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);

		const http = await registerNtfyTopic(appEnv, {
			url: "http://ntfy.example/t",
			mailboxIds: "all",
		});
		expect(http).toEqual({ error: "Invalid ntfy topic URL: URL must use https://" });

		const garbage = await registerNtfyTopic(appEnv, {
			url: "not a url",
			mailboxIds: "all",
		});
		expect(garbage).toEqual({ error: "Invalid ntfy topic URL: URL is not a valid absolute URL" });

		const empty = await registerNtfyTopic(appEnv, { url: "", mailboxIds: "all" });
		expect(empty).toEqual({ error: "Invalid ntfy topic URL: URL is empty" });

		const longName = await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/t",
			name: "x".repeat(81),
			mailboxIds: "all",
		});
		expect(longName).toEqual({ error: "Topic name must be 80 characters or fewer" });

		expect(await listNtfyTopics(appEnv)).toEqual([]);
	});

	it("keeps at most MAX_NTFY_TOPICS topics, refusing a new one and never pruning the rest", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		for (let i = 0; i < MAX_NTFY_TOPICS; i += 1) {
			const result = await registerNtfyTopic(appEnv, {
				url: `https://ntfy.example/topic-${i}`,
				mailboxIds: "all",
			});
			expect("topic" in result).toBe(true);
		}

		const overflow = await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/one-too-many",
			mailboxIds: "all",
		});
		expect(overflow).toEqual({
			error: `Too many ntfy topics: at most ${MAX_NTFY_TOPICS} are kept. Unregister one first.`,
		});

		// Nothing was pruned: the store still holds every earlier topic.
		const listed = await listNtfyTopics(appEnv);
		expect(listed).toHaveLength(MAX_NTFY_TOPICS);
		expect(listed.some((topic) => topic.url === "https://ntfy.example/one-too-many")).toBe(false);

		// Re-registering an existing URL is an update, not a new row, so it
		// passes at the cap.
		const update = await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/topic-0",
			name: "Still here",
			mailboxIds: "all",
		});
		expect("topic" in update).toBe(true);
		expect(await listNtfyTopics(appEnv)).toHaveLength(MAX_NTFY_TOPICS);
	});

	it("upserts by URL: unions mailbox ids, refreshes the name, keeps the id", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		const first = await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/shared",
			name: "Alpha",
			mailboxIds: ["a@example.com"],
		});
		const created = (first as { topic: NtfyTopic }).topic;

		const second = await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/shared",
			name: "Beta",
			mailboxIds: ["b@example.com"],
		});
		const updated = (second as { topic: NtfyTopic }).topic;
		expect(updated.id).toBe(created.id);
		expect(updated.created_at).toBe(created.created_at);
		expect(updated.name).toBe("Beta");
		expect(updated.mailbox_ids).toEqual(["a@example.com", "b@example.com"]);
		expect(await listNtfyTopics(appEnv)).toHaveLength(1);

		// A nameless re-registration unions the mailbox and keeps the label.
		const third = await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/shared",
			mailboxIds: ["c@example.com"],
		});
		const merged = (third as { topic: NtfyTopic }).topic;
		expect(merged.name).toBe("Beta");
		expect(merged.mailbox_ids).toEqual([
			"a@example.com",
			"b@example.com",
			"c@example.com",
		]);

		// "all" absorbs either side of the union.
		const fourth = await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/shared",
			mailboxIds: "all",
		});
		expect((fourth as { topic: NtfyTopic }).topic.mailbox_ids).toBe("all");
	});

	it("lists newest first by created_at, id breaking a tie", async () => {
		await seedTopics([
			topicRow({ id: "b", created_at: "2026-01-01T00:00:00.000Z" }),
			topicRow({ id: "a", created_at: "2026-03-01T00:00:00.000Z" }),
			topicRow({ id: "c", created_at: "2026-01-01T00:00:00.000Z" }),
		]);
		expect((await listNtfyTopics(appEnv)).map((topic) => topic.id)).toEqual([
			"a",
			"b",
			"c",
		]);
	});

	it("drops malformed rows and keeps the complete ones", async () => {
		await env.BUCKET.put(
			NTFY_TOPICS_KEY,
			JSON.stringify({
				topics: [
					topicRow({ id: "good-1", created_at: "2026-02-01T00:00:00.000Z" }),
					{ id: "no-url", mailbox_ids: "all", created_at: "2026-02-02T00:00:00.000Z" },
					{
						id: "bad-mailboxes",
						url: "https://ntfy.example/x",
						mailbox_ids: [],
						created_at: "2026-02-03T00:00:00.000Z",
					},
					topicRow({ id: "good-2", created_at: "2026-03-01T00:00:00.000Z" }),
				],
			}),
		);
		expect((await listNtfyTopics(appEnv)).map((topic) => topic.id)).toEqual([
			"good-2",
			"good-1",
		]);
	});

	it("unregisters by id and answers false for an unknown id", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		const created = (
			(await registerNtfyTopic(appEnv, {
				url: "https://ntfy.example/gone",
				mailboxIds: "all",
			})) as { topic: NtfyTopic }
		).topic;

		expect(await unregisterNtfyTopic(appEnv, "no-such-id")).toBe(false);
		expect(await unregisterNtfyTopic(appEnv, created.id)).toBe(true);
		expect(await listNtfyTopics(appEnv)).toEqual([]);
		expect(await unregisterNtfyTopic(appEnv, created.id)).toBe(false);
	});
});


// ── The test send ──────────────────────────────────────────────────


describe("sendNtfyTest", () => {
	it("POSTs a plain test notification and records last_ok_at", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		const topic = (
			(await registerNtfyTopic(appEnv, {
				url: "https://ntfy.example/test",
				mailboxIds: "all",
			})) as { topic: NtfyTopic }
		).topic;

		const calls: Request[] = [];
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = input instanceof Request ? input : new Request(input, init);
			calls.push(request.clone());
			return new Response(null, { status: 204 });
		}) as typeof fetch;

		const result = await sendNtfyTest(appEnv, topic, fetchImpl);
		expect(result).toEqual({ ok: true, status: 204 });
		expect(calls).toHaveLength(1);
		expect(calls[0]?.method).toBe("POST");
		expect(calls[0]?.url).toBe("https://ntfy.example/test");
		expect(calls[0]?.headers.get("title")).toBe("Agentic Inbox test");
		expect(calls[0]?.headers.get("tags")).toBe("email");
		expect(await calls[0]?.text()).toBe("This is a test notification.");

		const stored = await listNtfyTopics(appEnv);
		expect(stored[0]?.last_ok_at).not.toBeNull();
	});

	it("answers the guard's refusal for an unusable stored URL without fetching", async () => {
		const topic = topicRow({ url: "http://ntfy.example/plain" });
		let called = 0;
		const fetchImpl = (async () => {
			called += 1;
			return new Response(null, { status: 200 });
		}) as typeof fetch;

		const result = await sendNtfyTest(appEnv, topic, fetchImpl);
		expect(result).toEqual({ ok: false, status: null, error: "URL must use https://" });
		expect(called).toBe(0);
	});

	it("swallows a rejecting fetch", async () => {
		const topic = topicRow({ url: "https://ntfy.example/down" });
		const rejecting = (async () => {
			throw new Error("connection refused");
		}) as typeof fetch;

		const result = await sendNtfyTest(appEnv, topic, rejecting);
		expect(result).toEqual({
			ok: false,
			status: null,
			error: "connection refused",
		});
	});
});


// ── The fan-out ────────────────────────────────────────────────────


describe("notifyNtfy", () => {
	it("sends the exact notification: sanitized title, deep link, clamped subject", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		const mailbox = "ntfy-notify@example.com";
		await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/exact",
			mailboxIds: [mailbox],
		});
		const calls = captureFetch(() => new Response("ok", { status: 200 }));

		const result = await notifyNtfy(appEnv, mailbox, {
			sender: "ǹo-reply@example.org",
			subject: "s".repeat(PUSH_SUBJECT_MAX_LENGTH + 50),
			emailId: "ntfy-email-1",
		});

		expect(result).toEqual({
			attempted: 1,
			delivered: 1,
			failed: 0,
			skipped: false,
		});
		expect(calls).toHaveLength(1);
		const call = calls[0]!;
		expect(call.method).toBe("POST");
		expect(call.url).toBe("https://ntfy.example/exact");
		// The sender's non-Latin-1 character is sanitized so the header
		// value stays ByteString-safe.
		expect(call.request.headers.get("title")).toBe("?o-reply@example.org");
		expect(call.request.headers.get("click")).toBe(
			`agenticinbox://m/${encodeURIComponent(mailbox)}/e/ntfy-email-1`,
		);
		expect(call.request.headers.get("tags")).toBe("email");
		expect(await call.request.text()).toBe("s".repeat(PUSH_SUBJECT_MAX_LENGTH));
	});

	it("does nothing at all when no topic matches", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		const calls = captureFetch(() => new Response(null, { status: 200 }));

		const result = await notifyNtfy(appEnv, "ntfy-nobody@example.com", {
			sender: "alice@example.org",
			subject: "Hello",
			emailId: "ntfy-email-2",
		});

		expect(result).toEqual({
			attempted: 0,
			delivered: 0,
			failed: 0,
			skipped: true,
		});
		expect(calls).toHaveLength(0);
	});

	it("filters by mailbox: only rows for this mailbox or for all of them", async () => {
		await seedTopics([
			topicRow({
				id: "t-a",
				url: "https://ntfy.example/for-a",
				mailbox_ids: ["m-a@example.com"],
			}),
			topicRow({
				id: "t-b",
				url: "https://ntfy.example/for-b",
				mailbox_ids: ["m-b@example.com"],
			}),
			topicRow({ id: "t-all", url: "https://ntfy.example/for-everyone" }),
		]);
		const calls = captureFetch(() => new Response(null, { status: 200 }));

		await notifyNtfy(appEnv, "m-a@example.com", {
			sender: "a@example.org",
			subject: "Hi",
			emailId: "e1",
		});
		expect(ntfyCalls(calls).map((call) => call.url).sort()).toEqual([
			"https://ntfy.example/for-a",
			"https://ntfy.example/for-everyone",
		]);

		calls.length = 0;
		await notifyNtfy(appEnv, "m-c@example.com", {
			sender: "a@example.org",
			subject: "Hi",
			emailId: "e2",
		});
		expect(ntfyCalls(calls).map((call) => call.url)).toEqual([
			"https://ntfy.example/for-everyone",
		]);
	});

	it("skips a muted thread and sends again once it is unmuted", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		const mailbox = "ntfy-mute@example.com";
		await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/mute",
			mailboxIds: [mailbox],
		});
		await stubFor(mailbox).muteThread("muted-thread");
		const calls = captureFetch(() => new Response(null, { status: 200 }));

		const skipped = await notifyNtfy(appEnv, mailbox, {
			sender: "alice@example.org",
			subject: "Hello",
			threadId: "muted-thread",
			emailId: "ntfy-email-3",
		});
		expect(skipped).toEqual({
			attempted: 0,
			delivered: 0,
			failed: 0,
			skipped: true,
		});
		expect(calls).toHaveLength(0);

		await stubFor(mailbox).unmuteThread("muted-thread");
		const sent = await notifyNtfy(appEnv, mailbox, {
			sender: "alice@example.org",
			subject: "Hello",
			threadId: "muted-thread",
			emailId: "ntfy-email-4",
		});
		expect(sent).toEqual({
			attempted: 1,
			delivered: 1,
			failed: 0,
			skipped: false,
		});
		expect(calls).toHaveLength(1);
	});

	it("fails open when the mute lookup throws and never rejects", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		const mailbox = "ntfy-mute-fail@example.com";
		await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/mute-fail",
			mailboxIds: [mailbox],
		});
		const brokenEnv = {
			...env,
			MAILBOX: {
				idFromName: (name: string) => name,
				get: () => ({
					isThreadMuted: async () => {
						throw new Error("mute table unreadable");
					},
				}),
			},
		} as unknown as Env;
		const calls = captureFetch(() => new Response(null, { status: 200 }));

		const result = await notifyNtfy(brokenEnv, mailbox, {
			sender: "alice@example.org",
			subject: "Hello",
			threadId: "unreadable-thread",
			emailId: "ntfy-email-5",
		});

		expect(result).toEqual({
			attempted: 1,
			delivered: 1,
			failed: 0,
			skipped: false,
		});
		expect(calls).toHaveLength(1);
	});

	it("counts a stored URL the guard refuses as failed, without fetching", async () => {
		await seedTopics([
			topicRow({
				id: "t-bad",
				url: "http://ntfy.example/insecure",
				mailbox_ids: "all",
			}),
		]);
		const calls = captureFetch(() => new Response(null, { status: 200 }));

		const result = await notifyNtfy(appEnv, "ntfy-guard@example.com", {
			sender: "alice@example.org",
			subject: "Hello",
			emailId: "ntfy-email-6",
		});

		expect(result).toEqual({
			attempted: 1,
			delivered: 0,
			failed: 1,
			skipped: false,
		});
		expect(calls).toHaveLength(0);
	});

	it("swallows a rejecting fetch and reports the failure", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		const mailbox = "ntfy-reject@example.com";
		await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/reject",
			mailboxIds: [mailbox],
		});
		const rejecting = (async () => {
			throw new Error("ntfy down");
		}) as typeof fetch;

		const result = await notifyNtfy(
			appEnv,
			mailbox,
			{ sender: "alice@example.org", subject: "Hello", emailId: "ntfy-email-7" },
			rejecting,
		);

		expect(result).toEqual({
			attempted: 1,
			delivered: 0,
			failed: 1,
			skipped: false,
		});
	});

	it("bumps last_ok_at only when the stamp is at least a minute stale", async () => {
		const stale = new Date(Date.now() - 5 * 60_000).toISOString();
		await seedTopics([
			topicRow({
				id: "t-stale",
				url: "https://ntfy.example/stale",
				last_ok_at: stale,
			}),
		]);
		const calls = captureFetch(() => new Response(null, { status: 200 }));

		await notifyNtfy(appEnv, "ntfy-bump@example.com", {
			sender: "alice@example.org",
			subject: "Hello",
			emailId: "ntfy-email-8",
		});
		const afterFirst = (await listNtfyTopics(appEnv))[0]!;
		expect(afterFirst.last_ok_at).not.toBe(stale);
		expect(Date.parse(afterFirst.last_ok_at!)).toBeGreaterThan(Date.parse(stale));

		// A fresh stamp is left alone: the next delivery does not rewrite it.
		const fresh = new Date(Date.now() - 10_000).toISOString();
		await seedTopics([
			topicRow({
				id: "t-fresh",
				url: "https://ntfy.example/fresh",
				last_ok_at: fresh,
			}),
		]);
		await notifyNtfy(appEnv, "ntfy-bump@example.com", {
			sender: "alice@example.org",
			subject: "Hello",
			emailId: "ntfy-email-9",
		});
		const afterSecond = (await listNtfyTopics(appEnv))[0]!;
		expect(afterSecond.last_ok_at).toBe(fresh);
		expect(ntfyCalls(calls)).toHaveLength(2);
	});
});


// ── Inbound delivery ───────────────────────────────────────────────


/**
 * Deliver one MIME message through the real inbound path. `threadRef` rides
 * in the References header, which the pipeline reads as the thread id, so a
 * test knows the thread before the message is stored.
 */
async function deliver(mailbox: string, subject: string, threadRef?: string) {
	const lines = [
		"From: Alice <alice@example.org>",
		`To: ${mailbox}`,
		`Subject: ${subject}`,
		`Message-ID: <${crypto.randomUUID()}@example.org>`,
		...(threadRef ? [`References: <${threadRef}>`] : []),
		"Content-Type: text/html; charset=utf-8",
		"",
		"<p>Hello ntfy</p>",
	];
	const bytes = new TextEncoder().encode(lines.join("\r\n"));
	const ctx = createExecutionContext();
	const event: InboundEmailEvent = {
		raw: new Response(bytes).body as ReadableStream,
		rawSize: bytes.byteLength,
		to: mailbox,
	};
	await receiveEmail(event, appEnv, ctx);
	await waitOnExecutionContext(ctx);
}


/** The mailbox's inbox rows. */
async function inboxRows(mailbox: string): Promise<{ id: string; thread_id?: string | null }[]> {
	return (await stubFor(mailbox).getEmails({ folder: Folders.INBOX })) as {
		id: string;
		thread_id?: string | null;
	}[];
}


describe("inbound delivery", () => {
	it("fans out to a registered topic on a non-spam arrival", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		const mailbox = "ntfy-inbound@example.com";
		await registerMailbox(mailbox, PIPELINE_SETTINGS);
		await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/inbound",
			mailboxIds: [mailbox],
		});
		const calls = captureFetch(() => new Response(null, { status: 200 }));

		await deliver(mailbox, "Hello ntfy");

		const ntfy = ntfyCalls(calls);
		expect(ntfy).toHaveLength(1);
		expect(ntfy[0]?.method).toBe("POST");
		expect(ntfy[0]?.request.headers.get("title")).toBe("alice@example.org");
		expect(ntfy[0]?.request.headers.get("tags")).toBe("email");
		expect(await ntfy[0]?.request.text()).toBe("Hello ntfy");
		const click = ntfy[0]?.request.headers.get("click") ?? "";
		expect(click.startsWith(`agenticinbox://m/${encodeURIComponent(mailbox)}/e/`)).toBe(true);

		// The message itself is stored, the click names its id, and the
		// delivery was recorded on the topic.
		const rows = await inboxRows(mailbox);
		expect(rows).toHaveLength(1);
		expect(click.endsWith(`/e/${rows[0]?.id}`)).toBe(true);
		expect((await listNtfyTopics(appEnv))[0]?.last_ok_at).not.toBeNull();
	});

	it("skips spam arrivals entirely", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		const mailbox = "ntfy-inbound-spam@example.com";
		await registerMailbox(mailbox, PIPELINE_SETTINGS);
		await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/spam",
			mailboxIds: [mailbox],
		});
		await stubFor(mailbox).createRule({
			name: "Spam filter",
			match: { mode: "all", conditions: { from_contains: "alice@example.org" } },
			actions: { set_category: SPAM_CATEGORY_ID },
		});
		const calls = captureFetch(() => new Response(null, { status: 200 }));

		await deliver(mailbox, "Spam arrival");

		expect(ntfyCalls(calls)).toHaveLength(0);
		// The message itself is still delivered; only the notification is
		// skipped.
		expect(await inboxRows(mailbox)).toHaveLength(1);
	});

	it("skips a muted thread and notifies again once it is unmuted", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		const mailbox = "ntfy-inbound-mute@example.com";
		await registerMailbox(mailbox, PIPELINE_SETTINGS);
		await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/inbound-mute",
			mailboxIds: [mailbox],
		});
		const calls = captureFetch(() => new Response(null, { status: 200 }));

		// Positive control: the first arrival opens the thread and notifies.
		await deliver(mailbox, "Muted thread subject", THREAD_ID);
		expect(ntfyCalls(calls)).toHaveLength(1);
		expect((await inboxRows(mailbox))[0]?.thread_id).toBe(THREAD_ID);

		await stubFor(mailbox).muteThread(THREAD_ID);
		await deliver(mailbox, "Muted thread subject", THREAD_ID);
		expect(ntfyCalls(calls)).toHaveLength(1);
		// Only the notification is skipped: the message is still delivered.
		expect(await inboxRows(mailbox)).toHaveLength(2);

		await stubFor(mailbox).unmuteThread(THREAD_ID);
		await deliver(mailbox, "Muted thread subject", THREAD_ID);
		expect(ntfyCalls(calls)).toHaveLength(2);
		expect(await inboxRows(mailbox)).toHaveLength(3);
	});

	it("does not notify a mailbox no topic covers", async () => {
		await env.BUCKET.delete(NTFY_TOPICS_KEY);
		const mailbox = "ntfy-inbound-other@example.com";
		await registerMailbox(mailbox, PIPELINE_SETTINGS);
		await registerNtfyTopic(appEnv, {
			url: "https://ntfy.example/elsewhere",
			mailboxIds: ["someone-else@example.com"],
		});
		const calls = captureFetch(() => new Response(null, { status: 200 }));

		await deliver(mailbox, "Not for you");

		expect(ntfyCalls(calls)).toHaveLength(0);
		expect(await inboxRows(mailbox)).toHaveLength(1);
	});
});
