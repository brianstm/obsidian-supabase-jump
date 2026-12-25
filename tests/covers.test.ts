import { test } from "node:test";
import assert from "node:assert/strict";
import { covers, related } from "../src/utils";

test("text that only grew covers the older text", () => {
	assert.ok(covers("hello world", "hello"));
	assert.ok(covers("a\nnew line\nb", "a\nb"));
	assert.ok(covers("same", "same"));
});

test("adding in two places still covers when every old line is kept", () => {
	assert.ok(covers("top\na\nmiddle\nb\nend", "a\nb"));
});

test("removed or changed text is not covered", () => {
	assert.ok(!covers("hello", "hello world"));
	assert.ok(!covers("a\nB\nc", "a\nb\nc"));
	assert.ok(!covers("", "something"));
});

test("typing in the middle of a line is covered", () => {
	assert.ok(covers("The quick brown fox", "The brown fox"));
});

test("two devices that each added something different do not cover each other", () => {
	const base = "one\ntwo";
	const mac = "one\ntwo\nfrom mac";
	const phone = "one\nfrom phone\ntwo";
	assert.ok(!covers(mac, phone));
	assert.ok(!covers(phone, mac));
	assert.ok(covers(mac, base) && covers(phone, base));
});

test("blank lines are ignored", () => {
	assert.ok(covers("a\nb", "a\n\n\nb"));
});

test("an edited note is related to its older text, a different note isn't", () => {
	assert.ok(related("a\nb\nc\nd", "a\nb changed\nc\nd\ne"));
	assert.ok(related("# Main\none\ntwo\nthree", "# Main\none"));
	assert.ok(related("a single long line of text", "a single long line of text, longer"));
	assert.ok(!related("# Main\nyears of work\ndo not lose", "Shopping\nmilk\neggs"));
});
