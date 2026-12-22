export class MailFolderNotFoundError extends Error {
  readonly folderId: string;

  constructor(folderId: string, options?: ErrorOptions) {
    super("Destination mail folder not found", options);
    this.name = "MailFolderNotFoundError";
    this.folderId = folderId;
  }
}

export class MailThreadNotFoundError extends Error {
  constructor() {
    super("Mail thread not found");
    this.name = "MailThreadNotFoundError";
  }
}
