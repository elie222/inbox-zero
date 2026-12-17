CREATE INDEX CONCURRENTLY "ChatMessage_pendingTeamsMemory_idx"
ON "ChatMessage" (("metadata" ->> 'pendingMemoryExtractionFor'), "chatId", "createdAt")
WHERE "role" = 'user' AND "metadata" ->> 'pendingMemoryExtractionFor' LIKE 'teams:%';
