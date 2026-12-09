/**
 * Component: Reported Issue error (HTTP status for the issue routes)
 * Documentation: documentation/admin-features/request-deletion.md
 */

export class ReportedIssueError extends Error {
  constructor(
    message: string,
    public statusCode: number
  ) {
    super(message);
    this.name = 'ReportedIssueError';
  }
}
