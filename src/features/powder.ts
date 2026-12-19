import { type ChatInputCommandInteraction, EmbedBuilder, SlashCommandBuilder } from "discord.js";

type PowderResult =
  { kind: "found"; save: PowderSave } | { kind: "invalid" | "missing" | "unavailable" };

interface PowderSave {
  id: string;
  title: string;
  author: string;
  description: string;
  votes?: string;
}

export const powderCommand = new SlashCommandBuilder()
  .setName("id")
  .setDescription("Powder Toy 작품 ID로 조회")
  .addStringOption((option) => option.setName("save").setDescription("작품 ID").setRequired(true))
  .toJSON();

export async function lookupSave(input: string, fetcher = fetch): Promise<PowderResult> {
  const id = input.trim();
  if (!/^\d{1,10}$/.test(id) || Number(id) < 1 || Number(id) > 4_294_967_295) {
    return { kind: "invalid" };
  }

  try {
    const response = await fetcher(`https://powdertoy.co.uk/Browse/View.json?ID=${id}`, {
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: { accept: "application/json" },
    });
    if (response.status === 404 || response.status === 410) return { kind: "missing" };
    if (!response.ok) return { kind: "unavailable" };

    const value: unknown = await response.json();
    if (!value || typeof value !== "object") return { kind: "unavailable" };
    const data = value as Record<string, unknown>;
    if (data.IsBanned === true) return { kind: "missing" };
    if (
      data.ID !== Number(id) ||
      typeof data.Name !== "string" ||
      !data.Name.trim() ||
      typeof data.Username !== "string"
    ) {
      return { kind: "unavailable" };
    }
    return {
      kind: "found",
      save: {
        id: String(data.ID),
        title: data.Name,
        author: data.Username,
        description: typeof data.Description === "string" ? data.Description : "",
        votes:
          typeof data.ScoreUp === "number" && typeof data.ScoreDown === "number"
            ? `👍 ${data.ScoreUp} · 👎 ${data.ScoreDown}`
            : undefined,
      },
    };
  } catch {
    return { kind: "unavailable" };
  }
}

export function powderReply(result: PowderResult) {
  if (result.kind === "invalid") return { content: "유효한 작품 ID를 입력해주세요." };
  if (result.kind === "missing") return { content: "공개된 작품을 찾지 못했어요." };
  if (result.kind !== "found")
    return { content: "지금 작품 정보를 불러오지 못했어요. 잠시 뒤 다시 시도해주세요." };
  const { save } = result;
  const embed = new EmbedBuilder()
    .setTitle(save.title.slice(0, 256))
    .setURL(`https://powdertoy.co.uk/Browse/View.html?ID=${save.id}`)
    .setAuthor({ name: (save.author || "작성자 미상").slice(0, 256) })
    .setImage(`https://static.powdertoy.co.uk/${save.id}.png`)
    .addFields({
      name: "파일",
      value: `[다운로드](https://powdertoy.co.uk/GetSave.util?ID=${save.id}) · 앱 실행 인자: \`ptsave:${save.id}\``,
    })
    .setDescription(save.description.slice(0, 4096) || "작품 설명이 없어요.");
  if (save.votes) embed.setFooter({ text: save.votes });
  return { embeds: [embed] };
}

export async function handlePowder(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply();
  await interaction.editReply(
    powderReply(await lookupSave(interaction.options.getString("save", true))),
  );
}
