import { EmbedBuilder } from "discord.js";

const blank = "\u200B";

function httpUrl(value: string) {
  if (!value || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (
      ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      url.href.length <= 2048
    )
      return url.href;
  } catch {
    // Malformed legacy metadata remains visible in the memo text.
  }
}

export function memoCard(title: string, body: string, revision: number, updatedAt: string) {
  const visibleTitle = title.slice(0, 256);
  const embed = new EmbedBuilder().setTitle(visibleTitle).setColor(0x00ff7f);
  let footer = "";
  let iconURL: string | undefined;
  const description: string[] = [];
  const fields: { name: string; lines: string[] }[] = [];

  for (const line of body.split(/\r?\n/u)) {
    if (line.startsWith("#")) {
      fields.push({ name: line.slice(1).trim() || blank, lines: [] });
      continue;
    }
    const field = fields.at(-1);
    if (field) {
      field.lines.push(line);
      continue;
    }
    const directive = /^!(url|img|thumbnail|footer|footer_icon)[ \t]+(.*)$/iu.exec(line);
    if (!directive?.[1]) {
      description.push(line);
      continue;
    }
    const type = directive[1].toLowerCase();
    const arg = (directive[2] ?? "").trim();
    if (type === "footer") {
      footer = arg;
      continue;
    }
    const url = httpUrl(arg);
    if (!url) {
      description.push(line);
      continue;
    }
    if (type === "url") embed.setURL(url);
    else if (type === "img") embed.setImage(url);
    else if (type === "thumbnail") embed.setThumbnail(url);
    else iconURL = url;
  }

  const suffix = `(rev${revision})`;
  const visibleFooter = footer.slice(0, 2048 - suffix.length - 1);
  const text = visibleFooter ? `${visibleFooter} ${suffix}` : suffix;
  embed.setFooter(iconURL ? { text, iconURL } : { text });
  if (Number.isFinite(Date.parse(updatedAt))) embed.setTimestamp(Date.parse(updatedAt));
  const desc = description.join("\n").trim();
  let budget = 6000 - visibleTitle.length - text.length;
  const visible = desc.slice(0, Math.min(4096, budget)) || blank;
  embed.setDescription(visible);
  budget -= visible.length;
  let truncated =
    visibleTitle.length !== title.length ||
    visibleFooter.length !== footer.length ||
    desc.length > visible.length ||
    fields.length > 25;
  for (const field of fields.slice(0, 25)) {
    const value = field.lines.join("\n").trim() || blank;
    const name = field.name.slice(0, Math.min(256, budget - 1));
    if (budget < 2) {
      truncated = true;
      break;
    }
    const shown = value.slice(0, Math.min(1024, budget - name.length));
    embed.addFields({ name, value: shown });
    budget -= name.length + shown.length;
    if (name !== field.name || shown !== value) truncated = true;
  }
  return { embed, truncated };
}
