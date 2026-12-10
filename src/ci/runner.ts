/** True inside a GitHub Actions job (the runner sets GITHUB_ACTIONS=true). */
export function inGitHubActions(): boolean {
  return process.env.GITHUB_ACTIONS === 'true';
}
