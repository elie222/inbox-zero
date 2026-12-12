/** biome-ignore-all lint/suspicious/noConsole: we use console.log for development logs */
import get from "lodash/get";
import { log } from "next-axiom";
import { serializeError } from "serialize-error";
import { env } from "@/env";
import {
  CONTENT_FIELD_NAMES,
  normalizeRedactionFieldName,
  REDACTED_FIELD_NAMES,
  SENSITIVE_FIELD_NAMES,
} from "@/utils/redact-fields";

export type Logger = ReturnType<typeof createScopedLogger>;

type LogLevel = "info" | "error" | "warn" | "trace";

const NORMALIZED_REDACTED_FIELD_NAMES =
  normalizeFieldNames(REDACTED_FIELD_NAMES);
const NORMALIZED_CONTENT_FIELD_NAMES = normalizeFieldNames(CONTENT_FIELD_NAMES);
const NORMALIZED_SENSITIVE_FIELD_NAMES = normalizeFieldNames(
  SENSITIVE_FIELD_NAMES,
);

const colors = {
  info: "\x1b[0m", // white
  error: "\x1b[31m", // red
  warn: "\x1b[33m", // yellow
  trace: "\x1b[36m", // cyan
  reset: "\x1b[0m",
} as const;

export function createScopedLogger(scope: string) {
  if (typeof window === "undefined" && env.AXIOM_TOKEN)
    return createAxiomLogger(scope);
  if (env.NEXT_PUBLIC_LOG_SCOPES && !env.NEXT_PUBLIC_LOG_SCOPES.includes(scope))
    return createNullLogger();

  const createLogger = (fields: Record<string, unknown> = {}) => {
    const formatMessage = (
      level: LogLevel,
      message: string,
      args: unknown[],
    ) => {
      const allArgs = args.map((arg) => hashSensitiveFields(arg));
      if (Object.keys(fields).length > 0) {
        allArgs.push(hashSensitiveFields(fields));
      }

      const formattedArgs = allArgs
        .map((arg) => {
          if (arg instanceof Error) {
            return arg.message;
          }
          if (typeof arg === "object" && arg !== null) {
            // Handle objects that may contain Error instances
            const processedArg = processErrorsInObject(arg);
            return JSON.stringify(processedArg, null, 2);
          }
          return String(arg);
        })
        .join(" ");

      const msg = `[${scope}]: ${message} ${formattedArgs}`;

      if (env.NODE_ENV === "development") {
        // Replace literal \n with actual newlines for development logs
        const formattedMsg = msg.replace(/\\n/g, "\n");
        return `${colors[level]}${formattedMsg}${colors.reset}`;
      }
      return msg;
    };

    return {
      info: (message: string, ...args: unknown[]) =>
        console.log(formatMessage("info", message, args)),
      error: (message: string, ...args: unknown[]) =>
        console.error(formatMessage("error", message, args)),
      warn: (message: string, ...args: unknown[]) =>
        console.warn(formatMessage("warn", message, args)),
      trace: (
        message: string,
        ...args: Array<unknown> | [() => unknown] | [() => unknown[]]
      ) => {
        if (!env.ENABLE_DEBUG_LOGS) return;
        const first = args[0];
        const resolved = typeof first === "function" ? first() : args;
        const finalArgs = Array.isArray(resolved) ? resolved : [resolved];
        console.log(formatMessage("trace", message, finalArgs));
      },
      with: (newFields: Record<string, unknown>) =>
        createLogger({ ...fields, ...newFields }),
      flush: () => Promise.resolve(), // No-op for console logger
    };
  };

  return createLogger();
}

function createAxiomLogger(scope: string) {
  const createLogger = (fields: Record<string, unknown> = {}) => ({
    info: (message: string, args?: Record<string, unknown>) =>
      log.info(
        message,
        hashSensitiveFields({ scope, ...fields, ...formatError(args) }),
      ),
    error: (message: string, args?: Record<string, unknown>) =>
      log.error(
        message,
        hashSensitiveFields({ scope, ...fields, ...formatError(args) }),
      ),
    warn: (message: string, args?: Record<string, unknown>) =>
      log.warn(
        message,
        hashSensitiveFields({ scope, ...fields, ...formatError(args) }),
      ),
    trace: (
      message: string,
      args?: Record<string, unknown> | (() => Record<string, unknown>),
    ) => {
      if (!env.ENABLE_DEBUG_LOGS) return;
      const resolved = typeof args === "function" ? args() : args;
      log.debug(
        message,
        hashSensitiveFields({ scope, ...fields, ...formatError(resolved) }),
      );
    },
    with: (newFields: Record<string, unknown>) =>
      createLogger({ ...fields, ...newFields }),
    flush: () => log.flush(),
  });

  return createLogger();
}

function createNullLogger() {
  return {
    info: () => {},
    error: () => {},
    warn: () => {},
    trace: () => {},
    with: () => createNullLogger(),
    flush: () => Promise.resolve(),
  };
}

function formatError(args?: Record<string, unknown>) {
  if (env.NODE_ENV !== "production") return args;
  if (!args?.error) return args;

  const error = serializeError(args.error);
  const { error: _rawError, ...argsWithoutError } = args;

  return {
    ...argsWithoutError,
    error,
    errorMessage: getSimpleErrorMessage(error) ?? "Unknown error",
  };
}

function processErrorsInObject(obj: unknown): unknown {
  if (obj instanceof Error) {
    return obj.message;
  }

  if (Array.isArray(obj)) {
    return obj.map(processErrorsInObject);
  }

  if (typeof obj === "object" && obj !== null) {
    const processed: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      processed[key] = processErrorsInObject(value);
    }
    return processed;
  }

  return obj;
}

const NESTED_ERROR_MESSAGE_PATHS = [
  ["message"],
  ["error", "message"],
  ["cause", "message"],
  ["response", "data", "error", "message"],
  ["data", "error", "message"],
  ["lastError", "data", "error", "message"],
  ["error", "cause", "message"],
  ["error", "response", "data", "error", "message"],
  ["error", "data", "error", "message"],
  ["error", "lastError", "data", "error", "message"],
] as const;

function getSimpleErrorMessage(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;

  for (const path of NESTED_ERROR_MESSAGE_PATHS) {
    const value = get(error, path);
    if (typeof value === "string") return value;
  }

  return;
}

/**
 * Recursively processes an object to protect sensitive data:
 * - REDACTED_FIELD_NAMES: Replaced with boolean (never logged)
 * - CONTENT_FIELD_NAMES: Replaced with boolean in production (unless debug logs enabled)
 * - SENSITIVE_FIELD_NAMES: Hashed in production (raw in dev/test)
 *
 * Only works server-side - client-side logs are visible in browser anyway.
 */
function hashSensitiveFields<T>(obj: T, depth = 0): T {
  // Prevent infinite recursion and excessive processing
  const MAX_DEPTH = 10;
  if (depth > MAX_DEPTH) return "[redacted]" as T;

  if (obj === null || obj === undefined) {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => hashSensitiveFields(item, depth + 1)) as T;
  }

  // Only process plain objects - skip class instances, Error, Date, etc.
  if (isPlainObject(obj)) {
    const processed: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      const normalizedKey = normalizeRedactionFieldName(key);

      // Always redact tokens - never log them
      if (NORMALIZED_REDACTED_FIELD_NAMES.has(normalizedKey)) {
        processed[key] = !!value;
      }
      // Redact content fields in production (unless debug logs enabled)
      else if (
        NORMALIZED_CONTENT_FIELD_NAMES.has(normalizedKey) &&
        env.NODE_ENV === "production" &&
        !env.ENABLE_DEBUG_LOGS
      ) {
        processed[key] = !!value;
      }
      // Hash emails in production only (server-side only)
      else if (
        NORMALIZED_SENSITIVE_FIELD_NAMES.has(normalizedKey) &&
        typeof value === "string" &&
        env.NODE_ENV === "production" &&
        typeof window === "undefined" // Server-side check
      ) {
        // Dynamic import to avoid bundling crypto on client
        const { hash } = require("@/utils/hash");
        processed[key] = hash(value);
      }
      // Recursively process nested objects
      else if (typeof value === "object") {
        processed[key] = hashSensitiveFields(value, depth + 1);
      }
      // Pass through everything else
      else {
        processed[key] = value;
      }
    }
    return processed as T;
  }

  return obj;
}

function isPlainObject(obj: unknown): obj is Record<string, unknown> {
  if (typeof obj !== "object" || obj === null) return false;
  const proto = Object.getPrototypeOf(obj);
  return proto === Object.prototype || proto === null;
}

function normalizeFieldNames(fieldNames: Set<string>) {
  return new Set([...fieldNames].map(normalizeRedactionFieldName));
}
