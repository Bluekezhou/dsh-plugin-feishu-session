import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

// Where selections.json lives (unchanged from the pre-feishu-bot releases, so existing selections survive).
export const sessionDir = () => resolve(process.env.DSH_FEISHU_SESSION_DIR || join(process.env.DSH_PROFILE_DIR || join(homedir(), '.dsh'), 'feishu-session'))
