import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { SpamDetector } from "../src/guild/spam.js";

const at = Date.UTC(2026, 11, 19);

test("C# JudgeService preserves gauge and escalating count after a trigger", () => {
  const spam = new SpamDetector();
  for (let i = 0; i < 6; i++) assert.equal(spam.observe("chat", "a", at + i * 500), null);
  assert.deepEqual(spam.observe("chat", "a", at + 3000), { seconds: 5, count: 1 });
  assert.deepEqual(spam.observe("chat", "a", at + 3500), { seconds: 24, count: 2 });
  assert.equal(spam.observe("chat", "a", at + 11500), null);
  assert.equal(spam.observe("chat", "a", at + 11500), null);
});

test("C# JudgeService shares points by user and resets both sides of conversation", () => {
  const spam = new SpamDetector();
  spam.observe("one", "a", at);
  spam.observe("two", "a", at);
  for (let i = 1; i <= 4; i++) spam.observe(i % 2 ? "one" : "two", "a", at + i);
  assert.deepEqual(spam.observe("one", "a", at + 5), { seconds: 5, count: 1 });
  assert.equal(spam.observe("two", "b", at + 6), null);
  assert.equal(spam.observe("one", "a", at + 7), null);
});

test("C# JudgeService restores active counts without limiting duration and resets once on Sunday", () => {
  const spam = new SpamDetector();
  spam.restore("a", 99);
  assert.equal(spam.resetIfSunday(new Date(2026, 11, 19, 23, 59)), null);
  for (let i = 0; i < 5; i++) spam.observe("one", "a", at + i);
  assert.deepEqual(spam.observe("one", "a", at + 5), { seconds: 50000, count: 100 });
  assert.equal(spam.resetIfSunday(new Date(2026, 11, 20, 0, 0)), "2026-12-20");
  assert.equal(spam.resetIfSunday(new Date(2026, 11, 20, 0, 1)), null);
  for (let i = 6; i < 10; i++) spam.observe("one", "a", at + i);
  assert.deepEqual(spam.observe("one", "a", at + 10), { seconds: 5, count: 1 });
});

test("automatic moderation cannot turn on without guard configuration", () => {
  assert.equal(loadConfig({ DISCORD_GUILD_ID: "1" }).autoModeration, undefined);
  assert.throws(() => loadConfig({ DISCORD_GUILD_ID: "1", DISCORD_AUTO_MODERATION: "on" }));
  assert.deepEqual(
    loadConfig({
      DISCORD_GUILD_ID: "1",
      DISCORD_AUTO_MODERATION: "on",
      DISCORD_QUIET_CHANNEL_ID: "2",
      DISCORD_VERIFICATION_CHANNEL_ID: "3",
      DISCORD_STAFF_ROLE_ID: "4",
      DISCORD_MEMBER_ROLE_ID: "5",
      DISCORD_PUNISH_ROLE_ID: "6",
    }).autoModeration,
    { quietChannelId: "2" },
  );
});

test("a Sunday startup resets yesterday's strikes once and same-day restart keeps new strikes", () => {
  const sunday = new Date(2026, 11, 20, 12);
  const old = new SpamDetector("2026-12-13");
  old.restore("a", 9);
  assert.equal(old.resetIfSunday(sunday), "2026-12-20");
  for (let i = 0; i < 5; i++) old.observe("chat", "a", +sunday + i);
  assert.deepEqual(old.observe("chat", "a", +sunday + 5), { count: 1, seconds: 5 });
  const restarted = new SpamDetector("2026-12-20");
  restarted.restore("a", 1);
  assert.equal(restarted.resetIfSunday(sunday), null);
  for (let i = 0; i < 5; i++) restarted.observe("chat", "a", +sunday + i);
  assert.deepEqual(restarted.observe("chat", "a", +sunday + 5), { count: 2, seconds: 20 });
});
