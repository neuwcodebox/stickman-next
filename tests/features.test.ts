import assert from "node:assert/strict";
import test from "node:test";
import { ChannelType, type User } from "discord.js";
import { loadConfig, snowflake } from "../src/config.js";
import {
  CommunityStore,
  choose,
  experienceFor,
  isCafeWork,
  legacyXpConfig,
} from "../src/features/community.js";
import { MemoService, memoReply } from "../src/features/memo.js";
import { lookupSave, powderReply } from "../src/features/powder.js";
import { presenceDelayMs, selectPresence } from "../src/features/presence.js";
import { openStore } from "../src/store.js";

test("legacy-style memo history, delete, restore, and isolation", (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  const one = new MemoService(db, "1");
  const other = new MemoService(db, "2");
  assert.equal(one.write("한글", "첫 줄", "set"), 0);
  assert.equal(one.write("한글", "다음 줄", "append-line"), 1);
  assert.equal(one.current("한글")?.body, "첫 줄\n다음 줄");
  assert.equal(one.write("한글", "", "delete"), 1);
  assert.equal(one.resolve("한글").kind, "missing");
  assert.equal(one.write("한글", "", "restore"), 2);
  assert.equal(one.revision("한글", 0)?.body, "첫 줄");
  assert.equal(one.current("한글")?.body, "첫 줄\n다음 줄");
  assert.deepEqual(other.list("", false), []);
  assert.equal(other.resolve("한글").kind, "missing");
  one.write("A", "!redirect B", "set");
  one.write("B", "!redirect A", "set");
  assert.equal(one.resolve("A").kind, "cycle");
  one.write("script", "<script>throw 'this stays text'</script>", "set");
  assert.equal(one.current("script")?.body, "<script>throw 'this stays text'</script>");
});

test("keyword matches unique subscribers in the guild, never the author", (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  const one = new CommunityStore(db, "1");
  const other = new CommunityStore(db, "2");
  one.toggleKeyword("10", "works");
  one.toggleKeyword("11", "works");
  one.toggleKeyword("11", "work");
  other.toggleKeyword("12", "works");
  assert.deepEqual(one.subscribers("10", "works"), ["11"]);
  assert.equal(one.toggleKeyword("11", "works"), "removed");
  for (let index = 0; index < 9; index++)
    assert.equal(one.toggleKeyword("11", String(index)), "added");
  assert.equal(one.toggleKeyword("11", "extra"), "limit");
});

test("XP carries into the next level and preserves large Discord IDs", (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  const service = new CommunityStore(db, "1");
  const user = "18446744073709551610";
  service.setDescription(user, "hi");
  service.award(user, 990);
  service.award(user, 25);
  assert.deepEqual({ ...service.profile(user) }, { description: "hi", level: "1", xp: 15 });
  assert.equal(snowflake(user, "id"), user);
  assert.throws(() => snowflake("18446744073709551616", "id"));
  const config = loadConfig({
    DISCORD_GUILD_ID: "1",
    DISCORD_WORKS_CHANNEL_ID: "2",
    DISCORD_VERIFICATION_CHANNEL_ID: "3",
  });
  const content = "https://cafe.naver.com/powdertoy/123";
  assert.equal(experienceFor({ channelId: "2", content }, config), 500);
  assert.equal(experienceFor({ channelId: "3", content }, config), 0);
  assert.equal(
    isCafeWork(
      { channelId: "2", content: "https://other.example/?q=https://cafe.naver.com/powdertoy/123" },
      config,
    ),
    true,
  );
});

test("TPT contract validates inputs, endpoint, response and failure kinds", async () => {
  const fetcher: typeof fetch = async (url) => {
    assert.equal(url, "https://powdertoy.co.uk/Browse/View.json?ID=1");
    return Response.json({
      ID: 1,
      Name: "테스트",
      Username: "TPT",
      Description: "Fixture",
      ScoreUp: 2,
      ScoreDown: 1,
    });
  };
  assert.equal((await lookupSave("-1", fetcher)).kind, "invalid");
  const result = await lookupSave("1", fetcher);
  assert.equal(result.kind, "found");
  const reply = powderReply(result);
  assert.equal(reply.embeds?.[0]?.toJSON().url, "https://powdertoy.co.uk/Browse/View.html?ID=1");
  assert.equal(
    (await lookupSave("1", async () => new Response(null, { status: 404 }))).kind,
    "missing",
  );
  assert.equal(
    (await lookupSave("1", async () => new Response(null, { status: 500 }))).kind,
    "unavailable",
  );
  assert.equal(
    (await lookupSave("1", async () => Response.json({ Name: "wrong schema" }))).kind,
    "unavailable",
  );
});

test("legacy XP channel names only resolve unique text channels; explicit IDs win", () => {
  const config = { guildId: "1", database: ":memory:" };
  const works = { id: "2", name: "작품", type: ChannelType.GuildText };
  const other = { ...works, id: "3" };
  assert.equal(legacyXpConfig(config, works, [works]).worksChannelId, "2");
  assert.equal(legacyXpConfig(config, works, [works, other]).worksChannelId, undefined);
  assert.equal(
    legacyXpConfig({ ...config, worksChannelId: "4" }, works, [works]).worksChannelId,
    "4",
  );
  assert.equal(legacyXpConfig(config, { ...works, name: "constructor" }, [works]), config);
});

test("legacy recent is ordered, retains repeated edits, and starts empty after a bot restart", (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  const service = new MemoService(db, "1");
  service.write("a", "0", "set");
  service.write("a", "1", "set");
  service.write("a", "", "delete");
  assert.deepEqual(
    service.list("", true).map((r) => [r.title, r.revision]),
    [
      ["a", 0],
      ["a", 1],
    ],
  );
  assert.deepEqual(new MemoService(db, "1").list("", true), []);
  for (let i = 0; i < 21; i++) service.write("b", String(i), "set");
  assert.deepEqual(
    service.list("", true).map((r) => r.revision),
    Array.from({ length: 20 }, (_, i) => i + 1),
  );
});

test("legacy status chooses a random minute-to-hour delay and clears half of the time", () => {
  const items = ["a", "b"];
  assert.equal(
    selectPresence(items, () => 0),
    "a",
  );
  assert.equal(
    selectPresence(items, () => 1),
    "b",
  );
  assert.equal(
    selectPresence(items, () => 2),
    undefined,
  );
  assert.equal(
    selectPresence([], () => 0),
    undefined,
  );
  assert.equal(
    presenceDelayMs(() => 0),
    60000,
  );
  assert.equal(
    presenceDelayMs((ceiling) => ceiling - 1),
    3659000,
  );
});

test("legacy pick prioritizes newline, then comma, then literal space", () => {
  assert.equal(
    choose("a,b\nc,d", () => 0),
    "a,b",
  );
  assert.equal(
    choose("a b, c d", () => 1),
    "c d",
  );
  assert.equal(
    choose("a\tb c", () => 0),
    "a\tb",
  );
  assert.equal(
    choose("   ", () => 0),
    undefined,
  );
});

test("memo command preserves deployed write authorization while restoring revision behavior", async (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  const scope = {
    guildId: "1",
    database: ":memory:",
    memberRoleId: "member",
    staffRoleId: "staff",
  };
  const service = new MemoService(db, "1");
  const author = { id: "author" } as User;
  const roles =
    (...ids: string[]) =>
    async () =>
      new Set(ids);
  await memoReply(
    { action: "set", title: "shared", body: "denied" },
    author,
    service,
    scope,
    roles(),
  );
  assert.equal(service.current("shared"), undefined);
  await memoReply(
    { action: "set", title: "shared", body: "written" },
    author,
    service,
    scope,
    roles("member"),
  );
  await memoReply({ action: "delete", title: "shared" }, author, service, scope, roles("member"));
  assert.equal(service.resolve("shared").kind, "found");
  await memoReply({ action: "delete", title: "shared" }, author, service, scope, roles("staff"));
  assert.equal(service.resolve("shared").kind, "missing");
  await memoReply({ action: "restore", title: "shared" }, author, service, scope, roles("staff"));
  assert.equal(service.current("shared")?.revision, 1);
});
