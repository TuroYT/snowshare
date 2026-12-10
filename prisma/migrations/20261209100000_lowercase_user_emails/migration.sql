-- Lowercase existing user e-mail addresses. Rows whose lowercase form would collide with
-- another user are left as they are (lookups are case-insensitive, so they still work).
UPDATE "User" u
SET "email" = lower(u."email")
WHERE u."email" <> lower(u."email")
  AND NOT EXISTS (
    SELECT 1 FROM "User" o
    WHERE o."id" <> u."id" AND lower(o."email") = lower(u."email")
  );
