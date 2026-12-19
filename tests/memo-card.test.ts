import assert from "node:assert/strict";
import { test } from "node:test";
import { memoCard } from "../src/features/memo-card.js";
import { powderReply } from "../src/features/powder.js";

test("legacy memo presents fields and media without evaluating or mutating the body", () => {
  const body = [
    "!url https://example.org/wiki",
    "!img https://example.org/image.png",
    "!thumbnail https://example.org/thumb.png",
    "!footer Notes",
    "!footer_icon https://example.org/footer.png",
    "!img javascript:alert(1)",
    "Intro",
    "# 사전 정보",
    `본문 \${doNotRun()}`,
  ].join("\n");
  const { embed, truncated } = memoCard("시험", body, 7, "2026-12-19T00:00:00Z");
  assert.equal(truncated, false);
  assert.deepEqual(embed.toJSON().fields, [{ name: "사전 정보", value: `본문 \${doNotRun()}` }]);
  assert.equal(embed.toJSON().image?.url, "https://example.org/image.png");
  assert.equal(embed.toJSON().thumbnail?.url, "https://example.org/thumb.png");
  assert.equal(embed.toJSON().url, "https://example.org/wiki");
  assert.equal(embed.toJSON().footer?.text, "Notes (rev7)");
  assert.equal(embed.toJSON().footer?.icon_url, "https://example.org/footer.png");
  assert.match(embed.toJSON().description ?? "", /javascript:alert/);
});

test("large memos stay within Discord's embed limits and signal original attachment", () => {
  const body = [
    "a".repeat(5500),
    ...Array.from({ length: 34 }, () => `# ${"x".repeat(500)}\n${"y".repeat(2500)}`),
  ].join("\n");
  const { embed, truncated } = memoCard("test", body, 1, "invalid");
  assert.equal(truncated, true);
  assert.ok(embed.length <= 6000);
  assert.doesNotThrow(() => embed.toJSON());
});

test("Powder Toy card includes the original preview and download destinations", () => {
  const result = powderReply({
    kind: "found",
    save: { id: "467931", title: "Fixture", author: "Author", description: "" },
  });
  assert.ok("embeds" in result && result.embeds);
  const card = result.embeds[0]?.toJSON();
  assert.equal(card?.image?.url, "https://static.powdertoy.co.uk/467931.png");
  assert.match(
    card?.fields?.[0]?.value ?? "",
    /https:\/\/powdertoy.co.uk\/GetSave.util\?ID=467931/,
  );
});

test("long unfielded details and footer share the overall character budget", () => {
  const { embed, truncated } = memoCard(
    "t".repeat(120),
    `!footer ${"f".repeat(1900)}\n${"d".repeat(4000)}`,
    10,
    "invalid",
  );
  assert.equal(truncated, true);
  assert.ok(embed.length <= 6000);
  assert.doesNotThrow(() => embed.toJSON());
});
