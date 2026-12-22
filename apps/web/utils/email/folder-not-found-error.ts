export class MailFolderNotFoundError extends Error {
  readonly folderId: string;

  constructor(folderId: string, options?: ErrorOptions) {
    super("Destination mail folder not found", options);
    this.name = "MailFolderNotFoundError";
    this.folderId = folderId;
  }
}
