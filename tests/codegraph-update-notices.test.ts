// The once-per-process update check's user-facing lines, and the index notices an update
// rewrites: a moved binary names both versions, a check that could not run says why in one
// line, a check with nothing due stays silent, and a forced rebuild names the version it
// rebuilds for instead of reading like a first creation.
import assert from "node:assert/strict";
import test from "node:test";
import { codegraphUpdateNotice, indexedNotice, indexStartNotice } from "../src/extensions/codegraph-tools.ts";

test("codegraphUpdateNotice: a moved binary names the versions it moved between", () => {
	assert.deepEqual(codegraphUpdateNotice({ ran: true, from: "1.6.5", to: "1.6.7" }), {
		text: "CodeGraph updated 1.6.5 → 1.6.7",
		level: "info",
	});
});

test("codegraphUpdateNotice: a check that ran without moving the binary says nothing", () => {
	assert.equal(codegraphUpdateNotice({ ran: true, from: "1.6.5", to: "1.6.5" }), undefined);
	assert.equal(codegraphUpdateNotice({ ran: true }), undefined);
});

test("codegraphUpdateNotice: a check that could not run says why in one line", () => {
	assert.deepEqual(codegraphUpdateNotice({ ran: false, reason: "the registry latest is unavailable" }), {
		text: "CodeGraph update skipped: the registry latest is unavailable",
		level: "info",
	});
});

test("codegraphUpdateNotice: nothing due is silent, never narrated", () => {
	assert.equal(codegraphUpdateNotice({ ran: false }), undefined);
	assert.equal(codegraphUpdateNotice({ ran: false, reason: "" }), undefined);
});

test("indexStartNotice: the forced rebuild names the version it is rebuilding for", () => {
	assert.deepEqual(indexStartNotice("init", { from: "1.6.5", to: "1.6.7" }), {
		text: "updating project CodeGraph index to latest version 1.6.7...",
		level: "info",
	});
	assert.deepEqual(indexStartNotice("init"), {
		text: "initializing current repo for CodeGraph...",
		level: "info",
	});
	assert.deepEqual(indexStartNotice("sync", { from: "1.6.5", to: "1.6.7" }), {
		text: "syncing the CodeGraph index...",
		level: "info",
	});
});

test("indexedNotice: a rebuilt index names its version, a plain creation keeps its line", () => {
	assert.deepEqual(indexedNotice({ action: "init", ok: true, update: { from: "1.6.5", to: "1.6.7" } }, "/workspace"), {
		text: "CodeGraph index rebuilt for 1.6.7",
		level: "info",
	});
	assert.deepEqual(indexedNotice({ action: "init", ok: true }, "/workspace"), {
		text: "CodeGraph index created",
		level: "info",
	});
});
