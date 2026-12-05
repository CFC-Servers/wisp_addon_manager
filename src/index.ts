import YAML from "yaml"

import { WispInterface } from "wispjs"
import { generateUpdateWebhook, generateFailureWebhook } from "./discord.js"
import { gitCommitDiff, getLatestCommitHashes, getRepoPrivacy } from "./github.js"
import { updateServerConfig } from "./server_config.js"

import type { CompareDTO } from "./github.js"
import type { ChangeMap, FailureMap } from "./discord.js"
import type { AddonRemoteGitInfoMap, AddonURLToAddonMap, DesiredAddon, InstalledAddon }  from "./index_types.js"
import type { AddonDeleteInfo, AddonCreateInfo, AddonUpdateInfo  } from "./index_types.js"
import type { AddonDeleteFailure, AddonCreateFailure, AddonUpdateFailure } from "./index_types.js"
import type { ServerGitInfoFile } from "./index_types.js"

const logger = {
  info: console.log,
  error: console.error
}

// Normalizes anything thrown into a readable string. wispjs git ops reject
// with an FsError object ({ code, message, req, output }); timeouts and other
// failures reject with Error or string.
const errorToMessage = (e: any): string => {
  if (typeof e === "string") { return e }
  if (e instanceof Error) { return e.message }
  if (e && typeof e === "object") {
    const parts: string[] = []
    if (e.message) { parts.push(e.message) }
    if (e.code) { parts.push(`(${e.code})`) }
    if (e.output) { parts.push(`- ${e.output}`) }
    if (parts.length > 0) { return parts.join(" ") }
    return JSON.stringify(e)
  }
  return String(e)
}

const getOwnerRepoFromURL = (url: string) => {
  // "https://github.com/cfc-servers/cfc_cl_http_whitelist.git"
  
  // [ "https:", "", "github.com", "cfc-servers", "cfc_cl_http_whitelist.git" ]
  const spl = url.split("/")

  // "cfc-servers"
  const owner = spl[3]

  // "cfc_cl_http_whitelist.git"
  let repo = spl[4]

  // "cfc_cl_http_whitelist"
  repo = repo.split(".git")[0]

  // [ "cfc-servers", "cfc_cl_http_whitelist" ]
  return [owner, repo]
}

/* Tells the server to build a new gitinfo */
const buildCurrentGitInfo = async(wisp: WispInterface) => {
  try {
    // Tell the server to build the new gitinfo file (if it's up)
    const uuid = (Math.random() + 1).toString(36).substring(7)
    const nonce = `nanny-${uuid}`
    const command = `nanny ${nonce} gitinfo`
    await wisp.socket.sendCommandNonce(nonce, command)
    logger.info("Server has generated new git info - Reading the file now")
  } catch(e) {
    logger.error("Failed to generate current git info (Is the server down?) - Reading the file instead")
    logger.error(e)
  }
}

/* Reads the current gitinfo file from the server's filesystem */
const readCurrentGitInfo = async(wisp: WispInterface) => {
  return await wisp.api.Filesystem.ReadFile("/garrysmod/data/cfc/nanny_gitinfo.json")
}

// TODO: Parse this file with zod or similar
const getTrackedAddons = async (wisp: WispInterface) => {
  const installedAddons: {[key: string]: InstalledAddon} = {}

  await buildCurrentGitInfo(wisp)
  const infoFileContents = await readCurrentGitInfo(wisp)
  const serverGitInfoFile: ServerGitInfoFile = JSON.parse(infoFileContents)

  const generatedAt = serverGitInfoFile.generatedAt;
  const currentTimestamp = Math.floor(new Date().getTime() / 1000)
  logger.info(`Generated at: ${generatedAt}, Current Time: ${currentTimestamp} - Addon Data is ${currentTimestamp - generatedAt} seconds old`)

  // Create the map
  const serverInstalledAddons = serverGitInfoFile.installedAddons
  for (const installedAddon of serverInstalledAddons) {
    installedAddons[installedAddon.url] = installedAddon
  }

  return installedAddons
}

const getDesiredAddons = async (controlFile: string) => {
  const doc: any = YAML.parse(controlFile)

  const desiredAddons: {[key: string]: DesiredAddon} = {}
  for (const addon of doc.addons) {
    const url = addon.url.toLowerCase()

    const [owner, repo] = getOwnerRepoFromURL(url)

    const desired: DesiredAddon = {
      url: url,
      owner: owner,
      repo: repo,
      branch: addon.branch
    }

    if (addon.name) {
        desired.name = addon.name
    }

    desiredAddons[url] = desired
  }

  return desiredAddons
}

const cloneAddons = async (wisp: WispInterface, desiredAddons: DesiredAddon[], privacyMap: {[url: string]: boolean}) => {
  const successes: AddonCreateInfo[] = []
  const failures: AddonCreateFailure[] = []

  const addonClones = desiredAddons.map((addon) => {
    const url = `${addon.url}.git`
    const branch = addon.branch

    logger.info(`Cloning ${url} to /garrysmod/addons`)
    return wisp.socket.Git.clone(url, "/garrysmod/addons", branch)
  });

  const results = await Promise.allSettled(addonClones)

  for (const [index, result] of results.entries()) {
    const desiredAddon = desiredAddons[index]
    const url = desiredAddon.url

    if (result.status == "fulfilled") {
      const isPrivate = privacyMap[desiredAddon.url] ?? true

      const createdAddon: AddonCreateInfo = {
        addon: desiredAddon,
        isPrivate: isPrivate
      }
      logger.info(`Cloned ${url} to /garrysmod/addons\n`)

      // `name` comes straight from the YAML, meaning if it exists, its different than the base name and we need to move it
      const [_, name] = getOwnerRepoFromURL(url)
      const desiredName = desiredAddon.name

      if (desiredName) {
        logger.info(`New addon has a desired name. Renaming: ${name} -> ${desiredName}`)
        await wisp.api.Filesystem.RenameFile(`/garrysmod/addons/${name}`, `/garrysmod/addons/${desiredName}`)
      }

      successes.push(createdAddon)
    } else {
      const reason = errorToMessage(result.reason)

      const failedUpdate: AddonCreateFailure = {
        addon: desiredAddon,
        error: reason
      }

      failures.push(failedUpdate)
      logger.error(`Failed to clone ${url}`)
      logger.error(reason)
    }
  }

  return {
    failures: failures,
    successes: successes
  }
}

interface AddonUpdate {
  addon: InstalledAddon
  change?: CompareDTO
}

/*
 * If the error message is in this list, we should reclone the addon
 */
const errorsTriggeringReclone: {[key: string]: boolean} = {
    "No merge base found": true,
    "Unknown Error. Try again later.": true,
    "not_fast_forward": true
}

const updateAddon = async (wisp: WispInterface, addon: InstalledAddon) => {
  let pullResult
  try {
    pullResult = await wisp.socket.Git.pull(addon.path)
    logger.info("Got pull result:", pullResult)
  } catch (e: any) {
    const errorMessage = errorToMessage(e)

    logger.info("Full error message on pull:", `${errorMessage}'`)

    const isPrimaryBranch = addon.branch == "main" || addon.branch == "master"
    const canReclone = Object.keys(errorsTriggeringReclone).some((trigger) => errorMessage.includes(trigger))

    if (canReclone) {
        if (isPrimaryBranch) {
            logger.info( `'${errorMessage}' on primary branch pull. Ignoring in case it's temporary.`, addon.path, addon.branch )
            throw(e)
        } else {
            logger.info( `'${errorMessage}' on nonstandared branch pull - force pulling`, addon.path )

            try {
                pullResult = await wisp.socket.Git.pull(addon.path, 10000, true)
                logger.info("Got force pull result:", pullResult)
            } catch (forcePullError: any) {
                logger.info(`Force pull failed: ${errorToMessage(forcePullError)} - deleting and recloning`, addon.path)

                await wisp.api.Filesystem.DeleteFiles([addon.path])
                await wisp.socket.Git.clone(addon.url, "/garrysmod/addons", addon.branch)

                if (addon.name !== addon.repo) {
                    logger.info(`Recloned a broken repo that has a custom name: ${addon.url} wants to be at ${addon.name}`)
                    await wisp.api.Filesystem.RenameFile(`/garrysmod/addons/${addon.repo}`, `/garrysmod/addons/${addon.name}`)
                }

                pullResult = await wisp.socket.Git.pull(addon.path)
            }
        }
    } else {
        throw(e)
    }
  }

  const addonUpdate: AddonUpdate = {
    addon: addon
  }

  return { update: addonUpdate, newCommit: pullResult.commit }
}

const processControlFile = async (controlFile: string, toClone: DesiredAddon[], toUpdate: InstalledAddon[], toDelete: InstalledAddon[], installedAddons: AddonURLToAddonMap) => {
  const desiredAddons = await getDesiredAddons(controlFile)
  
  for (const [url, desiredAddon] of Object.entries(desiredAddons)) {
    // Installed URL contains .git, Desired do not
    const installedURL = `${url}.git`
    const installedAddon = installedAddons[installedURL]
  
    // If we don't have it, get it
    if (!installedAddon) {
      logger.info(`Desired Addon does not appear in Installed list: ${installedURL}`)
      toClone.push(desiredAddon)
      continue
    }
  
    const branchMatch = installedAddon.branch === desiredAddon.branch
  
    const desiredName = desiredAddon.name
    const installedName = installedAddon.name
    const nameMatch = desiredName ? desiredName == installedName : true
  
    // Otherwise, we have to check if the branch and dir name are correct
    // (This will trigger a deletion _and_ a clone)
    if (branchMatch && nameMatch) {
      toUpdate.push(installedAddon)
    } else {
      if (!branchMatch) {
          logger.info(`Branch mismatch for ${installedAddon.path}: ${installedAddon.branch} != ${desiredAddon.branch}`)
      }
  
      if (!nameMatch) {
          logger.info(`Name mismatch for ${installedAddon.path}: ${installedAddon.name} != ${desiredAddon.name}`)
      }
  
      toDelete.push(installedAddon)
      toClone.push(desiredAddon)
    }
  }
  
  for (const [url, installedAddon] of Object.entries(installedAddons)) {
    // Installed URL contains .git, Desired do not
    const installedURL = url.replace(".git", "")
  
    if (!(installedURL in desiredAddons)) {
      logger.info(`Installed addon is missing from desired list: ${installedURL} not in desiredAddons`)
      toDelete.push(installedAddon)
    }
  }
}

const handleDeleteQueue = async (wisp: WispInterface, toDelete: InstalledAddon[], allChanges: ChangeMap, allFailures: FailureMap) => {
  for (const addon of toDelete) {
    logger.info(`Deleting ${addon.path}`)

    try {
      await wisp.api.Filesystem.DeleteFiles([addon.path])

      const change: AddonDeleteInfo = {
        addon: addon,
      }

      allChanges.delete.push(change)
    } catch (e) {
      const errorMessage = errorToMessage(e)

      const failure: AddonDeleteFailure = {
        addon: addon,
        error: errorMessage
      }

      allFailures.delete.push(failure)
      logger.error(`Failed to delete ${addon.repo}`)
      logger.error(e)
    }
  }
}

const handleCloneQueue = async (wisp: WispInterface, ghPAT: string, toClone: DesiredAddon[], allChanges: ChangeMap, allFailures: FailureMap) => {
  const privacyMap = await getRepoPrivacy(ghPAT, toClone)
  // Repos we couldn't read are absent from the map, so they're skipped
  const cloneable = toClone.filter((addon) => addon.url in privacyMap)
  const cloneResult = await cloneAddons(wisp, cloneable, privacyMap)
  const failures = cloneResult.failures
  const successes = cloneResult.successes

  if (failures && failures.length > 0) {
    allFailures.create = [...allFailures.create, ...failures]
  }

  if (successes && successes.length > 0) {
    for (const created of successes) {
      const change: AddonCreateInfo = {
        addon: created.addon,
        isPrivate: created.isPrivate
      }

      allChanges.create.push(change)
    }
  }
}

const handleUpdateQueue = async(wisp: WispInterface, ghPAT: string, remoteGitInfo: AddonRemoteGitInfoMap, toUpdate: InstalledAddon[], allChanges: ChangeMap, allFailures: FailureMap) => {
  const addonUpdates = toUpdate.map((addon) => updateAddon(wisp, addon))
  const results = await Promise.allSettled(addonUpdates)
  logger.info("Handled all updates in the queue")

  for (const [index, result] of results.entries()) {
      if (result.status == "fulfilled") {
          const struct = result.value
          const update = struct.update
          const addon = update.addon
          const currentCommit = addon.commit
          const newCommit = struct.newCommit

          let change

          logger.info(`Checking for changes in ${addon.repo}, commit ${currentCommit} -> ${newCommit}`)
          if (currentCommit === newCommit) {
            logger.info(`No changes for ${addon.repo}`)
          } else {
            try {
                logger.info(`Changes detected for ${addon.repo} - getting diff`)
                change = await gitCommitDiff(ghPAT, addon.owner, addon.repo, currentCommit, newCommit)
            } catch(e: any) {
                logger.error(`Failed to retrieve git diff: ${e}`)
            }
          }

          const changeInfo: AddonUpdateInfo = {
            addon: update.addon,
            updateInfo: change,
            isPrivate: remoteGitInfo[addon.url]?.isPrivate ?? true
          }

          allChanges.update.push(changeInfo)
      } else {
          const addon = toUpdate[index]
          const errorMessage = errorToMessage(result.reason)

          const failure: AddonUpdateFailure = {
            addon: addon,
            error: errorMessage
          }

          allFailures.update.push(failure)
      }
  }
}

// Filters the given update queue to only include addons that /need/ an update
// (If its commit [as described by the gmod server] does not match the latest commit fetched from Git)
const filterUpdateQueue = (toUpdate: InstalledAddon[], remoteGitInfo: AddonRemoteGitInfoMap) => {
  return toUpdate.filter((addon: InstalledAddon) => {
    const remoteInfo = remoteGitInfo[addon.url]
    if (!remoteInfo) {
      return false
    }
    return addon.commit !== remoteInfo.latestCommit
  })
}

// If the desired branch doesn't exist, or isn't accessible by the checker, we should remove them and alert
const findBadBranches = (toUpdate: InstalledAddon[], remoteGitInfo: AddonRemoteGitInfoMap) => {
    return toUpdate.filter((addon: InstalledAddon) => {
        const remoteInfo = remoteGitInfo[addon.url]
        if (!remoteInfo) {
            return false
        }
        const latestCommit = remoteInfo.latestCommit

        return latestCommit === "UNKNOWN"
    })
}

async function manageAddons(wisp: any, serverName: string, ghPAT: string, alertWebhook: string, failureWebhook: string, controlFile?: string): Promise<FailureMap> {
  logger.info("Connected to Wisp - getting tracked addons")
  const installedAddons = await getTrackedAddons(wisp)

  logger.info("Received addons. Getting Remote git info")
  const remoteGitInfo: AddonRemoteGitInfoMap = await getLatestCommitHashes(ghPAT, installedAddons)

  const toClone: DesiredAddon[] = []
  const toUpdate: InstalledAddon[] = []
  const toDelete: InstalledAddon[] = []

  if (controlFile) {
    logger.info("Control file provided - getting desired addons")
    await processControlFile(controlFile, toClone, toUpdate, toDelete, installedAddons)
  } else {
    logger.info("No control file provided - updating all existing addons")
    for (const [_, installedAddon] of Object.entries(installedAddons)) {
      toUpdate.push(installedAddon)
    }
  }

  const allFailures: FailureMap = {
    create: [],
    update: [],
    delete: []
  }

  const allChanges: ChangeMap = {
    create: [],
    update: [],
    delete: []
  }

  // Deleted Addons
  if (toDelete.length > 0) {
    await handleDeleteQueue(wisp, toDelete, allChanges, allFailures)
  } else {
    logger.info("No addons to delete")
  }

  // New Addons
  if (toClone.length > 0) {
    await handleCloneQueue(wisp, ghPAT, toClone, allChanges, allFailures)
  } else {
    logger.info("No addons to clone")
  }


  // Updated Addons
  if (toUpdate.length > 0) {
    // This is a list of addons whose desired/current branch doesn't exist
    const badBranches = findBadBranches(toUpdate, remoteGitInfo)

    for (const addon of badBranches) {
        logger.info(`Bad branch detected for ${addon.repo}`)
        const failure: AddonUpdateFailure = {
          addon: addon,
          error: `Branch does not exist or is not accessible: '${addon.branch}'`
        }

        allFailures.update.push(failure)
    }

    // Remove the bad branches
    let filtered = toUpdate.filter((addon) => !badBranches.includes(addon))

    // Filter out addons that don't need an update
    filtered = filterUpdateQueue(filtered, remoteGitInfo)

    await handleUpdateQueue(wisp, ghPAT, remoteGitInfo, filtered, allChanges, allFailures)
  } else {
    logger.info("No addons to update")
  }

  logger.info("Failures:")
  logger.info(JSON.stringify(allFailures, null, 2))
  logger.info("\n")

  logger.info("Finished")

  await generateUpdateWebhook(allChanges, alertWebhook, serverName)
  await generateFailureWebhook(allFailures, failureWebhook, serverName)

  return allFailures
}

export type ManageAddonsConfig = {
  domain: string;
  uuid: string;
  serverName: string;
  token: string;
  ghPAT: string;
  alertWebhook: string;
  failureWebhook: string;
  controlFile?: string;
  serverConfig?: string;
}

export async function ManageAddons(config: ManageAddonsConfig): Promise<FailureMap> {
  const {
    domain, uuid, serverName,
    token, ghPAT, alertWebhook,
    failureWebhook, controlFile,
    serverConfig
  } = config

  const wisp = new WispInterface(domain, uuid, token, ghPAT)

  let failures: FailureMap

  try {
    failures = await manageAddons(wisp, serverName, ghPAT, alertWebhook, failureWebhook, controlFile)
    await buildCurrentGitInfo(wisp) // Update the gitinfo file now that we're done
    await updateServerConfig(wisp, failureWebhook, serverName, serverConfig)
    logger.info("manageAddons done, disconnecting from Wisp...")
    await wisp.disconnect()
    logger.info("Disconnected from Wisp - done!")

    return failures
  } catch (e) {
    logger.error(e)
    logger.info("manageAddons errored, disconnecting from Wisp...")
    await wisp.disconnect()
    logger.info("Disconnected from Wisp - done!")
    throw e
  }
}
