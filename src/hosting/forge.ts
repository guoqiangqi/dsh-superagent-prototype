/** The repository operations the workflow uses. GitHub and GitCode each implement this; the workflow rules stay the same. */

/** One issue or pull request, in the shape the workflow already reads from GitHub. */
export interface ForgeItem {
  number: number
  title: string
  body: string | null
  state: string
  user: { login: string }
  labels: { name: string }[]
  assignees: { login: string }[]
  head?: { sha: string }
}
/** One human comment, with a numeric id so a reply can point at it. */
export interface ForgeComment { id: number; actor: string; text: string; replyTo?: number; at?: string }
/** Result of asking the host to merge a pull request. `unreadable` means the body was not JSON. */
export interface ForgeMerge { merged?: boolean; message?: string; unreadable?: boolean }
/**
 * Writes and reads for one repository on one host.
 * `login` is the agent account on that host, which triage does not assign to itself.
 */
export interface Forge {
  readonly login: string
  load(number: number, pull: boolean): Promise<ForgeItem>
  comments(number: number, pull: boolean): Promise<ForgeComment[]>
  changedPaths(number: number): Promise<string[]>
  maintainers(): Promise<string>
  comment(number: number, body: string): Promise<void>
  addAssignee(number: number, login: string, pull: boolean): Promise<void>
  closeIssue(number: number): Promise<void>
  closePull(number: number): Promise<void>
  merge(number: number): Promise<ForgeMerge>
}
