import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { SpamDetector } from "../src/guild/spam.js";

const at = Date.UTC(2026, 11, 19);

test("only rapid same-channel bursts hit the threshold and slow conversation resets", () => {
  const spam = new SpamDetector();
  for (let i = 0; i < 6; i++) assert.equal(spam.observe("chat", "a", at + i * 500), null);
  assert.equal(spam.observe("chat", "a", at + 3000), 5);
  for (let i = 0; i < 30; i++) {
    assert.equal(spam.observe("chat", i % 2 === 0 ? "a" : "b", at + 4000 + i * 500), null);
  }
  for (let i = 0; i < 30; i++) {
    assert.equal(spam.observe("chat2", "a", at + i * 8000), null);
  }
  assert.equal(spam.observe("chat2", "a", at), null);
});

test("repeat penalties increase on successful moderation and reset the following week", () => {
  const spam = new SpamDetector();
  spam.observe("chat", "a", at);
  assert.equal(spam.duration("a", 5), 5);
  spam.record("a");
  assert.equal(spam.duration("a", 5), 20);
  for (let i = 0; i < 80; i++) spam.record("a");
  assert.equal(spam.duration("a", 5), 900);
  spam.observe("chat", "a", at + 24 * 60 * 60 * 1000);
  assert.equal(spam.duration("a", 5), 5);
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
