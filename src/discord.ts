import type { CommitDTO } from "./github.js"
import type { InstalledAddon, DesiredAddon } from "./index_types.js"
import type { AddonDeleteInfo, AddonCreateInfo, AddonUpdateInfo } from "./index_types.js"
import type { AddonDeleteFailure, AddonCreateFailure, AddonUpdateFailure } from "./index_types.js"

interface Embed {
  title: string
  description: string
  url?: string
  color?: number
  timestamp?: string
}

const MAX_EMBEDS_PER_MESSAGE = 10
const MAX_TOTAL_EMBED_SIZE = 6000
const MAX_DESCRIPTION_LENGTH = 4000
const MAX_UPDATE_DESCRIPTION_LENGTH = 2048
const MAX_COMMIT_MESSAGE_LENGTH = 50

const EMBED_COLORS = {
  update: 0x1E90FF,
  delete: 0xFF4500,
  create: 0x32CD32,
}

const hiddenURL = "https://github.com/404"

const makeEmbed = (embed: Omit<Embed, "timestamp">): Embed => ({
  ...embed,
  timestamp: new Date().toISOString(),
})

const embedSize = (embed: Embed) => embed.title.length + embed.description.length

const chunkEmbeds = (embeds: Embed[]): Embed[][] => {
  const chunks: Embed[][] = []

  for (const embed of embeds) {
    const chunk = chunks[chunks.length - 1]
    const chunkSize = chunk?.reduce((total, e) => total + embedSize(e), 0) ?? 0

    const fits = chunk
      && chunk.length < MAX_EMBEDS_PER_MESSAGE
      && chunkSize + embedSize(embed) <= MAX_TOTAL_EMBED_SIZE

    if (fits) {
      chunk.push(embed)
    } else {
      chunks.push([embed])
    }
  }

  return chunks
}

const getLinkForAddon = (addon: InstalledAddon | DesiredAddon) => {
  const url = `${addon.url.replace(".git", "")}/tree/${addon.branch}`
  return `[**${addon.name || addon.repo}**](${url})`
}

const formatCommit = (commit: CommitDTO, isPrivate: boolean, maskURL: string): string => {
  const mask = (text: string) => text.replace(/[^ ]/g, "❚")

  let message = isPrivate ? mask(commit.message) : commit.message
  if (message.length > MAX_COMMIT_MESSAGE_LENGTH) {
    message = `${message.substring(0, MAX_COMMIT_MESSAGE_LENGTH)}...`
  }

  const sha = (isPrivate ? mask(commit.sha) : commit.sha).substring(0, 6)
  const prefix = isPrivate ? "🔒" : commit.verified ? "✅" : "#️⃣"
  const username = isPrivate ? "?" : commit.author.username
  const authorURL = isPrivate ? maskURL : commit.author.url
  const commitURL = isPrivate ? maskURL : commit.url

  const time = `_(<t:${Date.parse(commit.date) / 1000}:R>)_`
  const header = `**[@${username}](${authorURL}) - [\`${prefix}${sha}\`](${commitURL}):**᲼${time}`

  return `${header}\n\`\`\`${message}\`\`\``
}

const buildUpdateDescription = (commitLines: string[]): string => {
  let description = ""

  for (let i = 0; i < commitLines.length; i++) {
    const andMore = `\n_And ${commitLines.length - i} more..._`

    if (description.length + commitLines[i].length > MAX_UPDATE_DESCRIPTION_LENGTH - andMore.length) {
      return description + andMore
    }

    description += `${commitLines[i]}\n`
  }

  return description
}

const generateUpdateEmbed = (update: AddonUpdateInfo): Embed => {
  const { addon, updateInfo, isPrivate = false } = update
  const commits = updateInfo?.commits ?? []

  // unique per addon or the client hides all but the first embed with a shared url
  const maskURL = `${hiddenURL}#${addon.name}`

  return makeEmbed({
    title: `🚀 Updates for: **\`${addon.name}\`**`,
    description: buildUpdateDescription(commits.map(commit => formatCommit(commit, isPrivate, maskURL))),
    url: isPrivate ? maskURL : updateInfo?.url,
    color: EMBED_COLORS.update,
  })
}

const generateDeleteEmbed = (deletes: AddonDeleteInfo[]): Embed =>
  makeEmbed({
    title: "🗑️ Removed",
    description: deletes.map(({ addon }) => `- [**${addon.name}**](${addon.url})`).join("\n"),
    color: EMBED_COLORS.delete,
  })

const generateAddedEmbed = (creates: AddonCreateInfo[]): Embed =>
  makeEmbed({
    title: "✨ New Addons",
    description: creates.map(({ addon, isPrivate }) => {
      const url = isPrivate ? hiddenURL : `${addon.url}/tree/${addon.branch}`
      return `- [**${addon.name || addon.repo}**](${url})`
    }).join("\n"),
    color: EMBED_COLORS.create,
  })

const failureSection = (
  title: string,
  failures: { addon: InstalledAddon | DesiredAddon; error: string }[],
): string | null => {
  if (failures.length === 0) { return null }

  const list = failures.map(({ addon, error }) => `- ${getLinkForAddon(addon)}: \`${error}\``)
  return `${title}\n${list.join("\n")}`
}

export interface ChangeMap {
  update: AddonUpdateInfo[]
  delete: AddonDeleteInfo[]
  create: AddonCreateInfo[]
}

export interface FailureMap {
  update: AddonUpdateFailure[]
  delete: AddonDeleteFailure[]
  create: AddonCreateFailure[]
}

const WEBHOOK_SEND_ATTEMPTS = 3

const sendWebhook = async (webhook: string, embeds: Embed[], content: string): Promise<boolean> => {
  const body = JSON.stringify({ embeds, content })
  const headers = new Headers({ "Content-Type": "application/json" })

  console.log("Webhook payload:", body)

  for (let attempt = 1; attempt <= WEBHOOK_SEND_ATTEMPTS; attempt++) {
    // wait=true makes Discord return the stored message, so embeds it silently dropped are detected
    const response = await fetch(`${webhook}?wait=true`, { method: "POST", body, headers })

    if (!response.ok) {
      console.error("Failed to send webhook", response.statusText, response.status, await response.text())
    } else {
      const message = await response.json().catch(() => null)
      const storedEmbeds = message?.embeds ?? []
      const stored = storedEmbeds.length

      if (stored === embeds.length) {
        console.log(`Webhook sent (${stored} embed(s) stored)`)
        return true
      }

      const titles = (embeds: Embed[]) => embeds.map((embed) => embed.title)
      console.error(`Webhook stored ${stored} embed(s), expected ${embeds.length}`)
      console.error("Sent titles:", titles(embeds))
      console.error("Stored titles:", titles(storedEmbeds))
    }

    await new Promise((resolve) => setTimeout(resolve, attempt * 1000))
  }

  console.error(`Webhook delivery failed after ${WEBHOOK_SEND_ATTEMPTS} attempts (${embeds.length} embed(s))`)
  return false
}

export const generateUpdateWebhook = async (changes: ChangeMap, alertWebhook: string, serverName: string) => {
  const send = (embeds: Embed[]) => {
    if (!alertWebhook) { throw new Error("No webhook URL provided") }
    return sendWebhook(alertWebhook, embeds, `🔸 Addon Updates for: **\`${serverName}\`**`)
  }

  const summary: Embed[] = []
  if (changes.create.length > 0) { summary.push(generateAddedEmbed(changes.create)) }
  if (changes.delete.length > 0) { summary.push(generateDeleteEmbed(changes.delete)) }
  if (summary.length > 0) { await send(summary) }

  const updates = changes.update.map(generateUpdateEmbed)
  const chunks = chunkEmbeds(updates)
  console.log(`Sending ${updates.length} update embed(s) across ${chunks.length} message(s)`)

  for (const chunk of chunks) {
    await send(chunk)
  }
}

export const generateFailureWebhook = async (failures: FailureMap, alertWebhook: string, serverName: string) => {
  const sections = [
    failureSection("🗑️ Failed to remove addons:", failures.delete),
    failureSection("✨ Failed to add addons:", failures.create),
    failureSection("🚀 Failed to update addons:", failures.update),
  ].filter((section): section is string => section !== null)

  if (sections.length === 0) {
    console.log("No failures to report")
    return
  }

  const header = `### ❌ Failures encountered while updating: **\`${serverName}\`**`
  return sendWebhook(alertWebhook, [], [header, ...sections].join("\n\n"))
}

const splitConfigDiffIntoEmbeds = (serverName: string, configDiff: string): Embed[] => {
  const firstTitle = `📜 Server Config Update: **\`${serverName}\`**`
  const embeds: Embed[] = []

  let description = "```diff\n"
  let isFirstEmbed = true

  const flush = () => {
    embeds.push(makeEmbed({
      title: isFirstEmbed ? firstTitle : "cont.",
      description: description + "```",
    }))
    isFirstEmbed = false
  }

  for (const line of configDiff.split("\n")) {
    const lineWithNewline = line + "\n"

    if ((description + lineWithNewline).length > MAX_DESCRIPTION_LENGTH - 3) {
      flush()
      description = "```diff\n" + lineWithNewline
    } else {
      description += lineWithNewline
    }
  }
  flush()

  return embeds
}

export const sendServerConfigEmbed = async (webhook: string, serverName: string, configDiff: string) => {
  const embeds = splitConfigDiffIntoEmbeds(serverName, configDiff)

  for (const chunk of chunkEmbeds(embeds)) {
    await sendWebhook(webhook, chunk, "")
  }
}
