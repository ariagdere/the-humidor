-- Uygulama artık fotoğraf çekmiyor (link'ten indirme), yüklemiyor ve saklamıyor.
-- Bu migration eski fotoğraf sütunlarını kaldırır:
--   photo_data  -- indirilen/yüklenen görselin kendisi (BYTEA, veritabanında asıl yer kaplayan kısım)
--   photo_mime  -- görselin türü
--   photo_url   -- görselin indirildiği dış link
--
-- DİKKAT: Geri alınamaz -- kayıtlı tüm puro fotoğrafları kalıcı olarak silinir.
--
-- SIRA: önce kodu deploy et (PR'ı merge et), SONRA bunu çalıştır. Yeni kod bu
-- sütunlara hiç dokunmuyor; eski kod ise dokunuyor, yani bu migration deploy'dan
-- önce çalışırsa deploy bitene kadar liste/kart ekranları hata verir.
-- IF EXISTS sayesinde tekrar çalıştırmak güvenli.
ALTER TABLE cigars
  DROP COLUMN IF EXISTS photo_data,
  DROP COLUMN IF EXISTS photo_mime,
  DROP COLUMN IF EXISTS photo_url;
