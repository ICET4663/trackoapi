-- Applied on production 17 December 2026.
-- The policy "Tracko public media read" let any role (including anon, with the project's publishable anon key)
-- SELECT every row of storage.objects in tracko-media, which is what the Storage list call reads: anyone with that
-- key could list every stored file name (ID cards, licences, truck documents). It is not needed for serving files:
-- while the bucket is public, /object/public/... serves a file without any policy, and the API uploads and signs
-- links with the service role, which bypasses RLS. After this, storage.objects has RLS on and no policies.
-- To undo (not recommended):
--   create policy "Tracko public media read" on storage.objects for select using (bucket_id = 'tracko-media');
drop policy if exists "Tracko public media read" on storage.objects;
