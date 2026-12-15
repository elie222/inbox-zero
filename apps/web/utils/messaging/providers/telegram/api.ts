type TelegramBotApiResponse<T> = {
  ok: boolean;
  result?: T;
  description?: string;
};

export async function callTelegramBotApi<T>({
  botToken,
  apiMethod,
  body,
  requestMethod,
  signal,
}: {
  botToken: string;
  apiMethod: string;
  body?: BodyInit;
  signal?: AbortSignal;
  requestMethod?: "GET" | "POST";
}): Promise<T> {
  const response = await fetch(
    `https://api.telegram.org/bot${botToken}/${apiMethod}`,
    {
      method: requestMethod ?? "POST",
      ...(body ? { body } : {}),
      cache: "no-store",
      ...(signal && { signal }),
      redirect: "error",
    },
  );

  if (!response.ok) {
    throw new Error(
      `Telegram ${apiMethod} request failed (${response.status})`,
    );
  }

  const payload = (await response.json()) as TelegramBotApiResponse<T>;
  if (!payload.ok) {
    throw new Error(
      payload.description || `Telegram ${apiMethod} returned a failed response`,
    );
  }

  if (!("result" in payload)) {
    throw new Error(`Telegram ${apiMethod} returned no result payload`);
  }

  return payload.result as T;
}

export async function fetchTelegramFile({
  botToken,
  fileId,
  signal,
}: {
  botToken: string;
  fileId: string;
  signal: AbortSignal;
}) {
  const file = await callTelegramBotApi<{ file_path?: string }>({
    botToken,
    apiMethod: "getFile",
    body: new URLSearchParams({ file_id: fileId }),
    signal,
  });
  if (!file.file_path) throw new Error("Telegram file path unavailable");
  return fetch(
    `https://api.telegram.org/file/bot${botToken}/${file.file_path}`,
    { signal, redirect: "error", cache: "no-store" },
  );
}
