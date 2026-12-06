import { Router } from "express";
import pool from "../db";
import { asyncHandler } from "../asyncHandler";
import { ANTHROPIC_VERSION, MODEL, PAIRING_INSTRUCTIONS, PAIRING_JSON_FIELDS, extractJson } from "./extract";

const router = Router();

// Uygulama artık fotoğraf çekmiyor, yüklemiyor, saklamıyor. Eski fotoğraf
// sütunları (photo_data / photo_mime / photo_url) 011 migration'ı çalışana
// kadar tabloda durabilir; "RETURNING *" satırlarında megabaytlarca binary
// veri JSON'a girmesin diye onları burada ayıklıyoruz. Sütunlar silindikten
// sonra bu fonksiyon hiçbir şey yapmaz -- migration'ın ne zaman çalıştığı
// önemli olmasın diye bilerek bırakıldı.
function withoutPhotoColumns(row: Record<string, unknown>): Record<string, unknown> {
  const { photo_data: _data, photo_mime: _mime, photo_url: _url, ...rest } = row;
  return rest;
}

// GET /api/cigars — künye listesi + kalan adet + puan (liste görünümü için)
router.get(
  "/",
  asyncHandler(async (_req, res) => {
    const result = await pool.query(`
      SELECT c.id, c.brand, c.line, c.vitola, c.length_mm, c.ring_gauge, c.filler, c.binder,
             c.wrapper, c.origin, c.strength, c.flavor_profile, c.notes,
             c.created_at, c.updated_at, c.draw_score, c.burn_score, c.construction_score,
             c.finish_score, c.overall_score, c.strength_experienced, c.scoring_notes, c.duration_minutes,
             c.pairing_whiskey, c.pairing_brandy, c.pairing_coffee, c.pairing_drink,
             c.is_favorite,
             s.total_bought, s.total_smoked, s.quantity_remaining
      FROM cigars c
      JOIN cigars_with_stock s ON s.id = c.id
      ORDER BY c.is_favorite DESC, c.brand, c.line NULLS LAST, c.vitola
    `);
    res.json(result.rows);
  })
);

// GET /api/cigars/:id — künye detayı + alım geçmişi + tadım geçmişi
router.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    // Önceki sürüm 2 ayrı round-trip yapıyordu (cigar+stock, sonra paralel
    // purchases+tastings). Railway'e her round-trip gerçek network gecikmesi
    // ekliyor — json_agg ile üçünü TEK sorguda, tek round-trip'te çekiyoruz.
    const result = await pool.query(
      `SELECT c.id, c.brand, c.line, c.vitola, c.length_mm, c.ring_gauge, c.filler, c.binder,
              c.wrapper, c.origin, c.strength, c.flavor_profile, c.notes,
              c.created_at, c.updated_at, c.draw_score, c.burn_score, c.construction_score,
              c.finish_score, c.overall_score, c.strength_experienced, c.scoring_notes, c.duration_minutes,
              c.pairing_whiskey, c.pairing_brandy, c.pairing_coffee, c.pairing_drink,
              c.is_favorite,
              s.total_bought, s.total_smoked, s.quantity_remaining,
        COALESCE(
          (SELECT json_agg(p.* ORDER BY p.purchase_date DESC NULLS LAST, p.id DESC)
           FROM purchases p WHERE p.cigar_id = c.id),
          '[]'
        ) AS purchases,
        COALESCE(
          (SELECT json_agg(t.* ORDER BY t.tasting_date DESC, t.id DESC)
           FROM tastings t WHERE t.cigar_id = c.id),
          '[]'
        ) AS tastings,
        COALESCE(
          (SELECT json_agg(json_build_object('humidor_id', a.humidor_id, 'humidor_name', h.name, 'quantity', a.quantity) ORDER BY h.name)
           FROM cigar_humidor_allocations a JOIN humidors h ON h.id = a.humidor_id
           WHERE a.cigar_id = c.id),
          '[]'
        ) AS humidor_allocations
       FROM cigars c
       JOIN cigars_with_stock s ON s.id = c.id
       WHERE c.id = $1`,
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Puro bulunamadı" });
    }

    res.json(result.rows[0]);
  })
);

// POST /api/cigars — yeni künye oluştur
router.post(
  "/",
  asyncHandler(async (req, res) => {
    const {
      brand,
      line,
      vitola,
      length_mm,
      ring_gauge,
      filler,
      binder,
      wrapper,
      origin,
      strength,
      flavor_profile,
      notes,
      pairing_whiskey,
      pairing_brandy,
      pairing_coffee,
      pairing_drink,
    } = req.body;

    if (!brand || typeof brand !== "string") {
      return res.status(400).json({ error: "brand alanı zorunlu" });
    }

    const result = await pool.query(
      `INSERT INTO cigars
        (brand, line, vitola, length_mm, ring_gauge, filler, binder, wrapper, origin, strength, flavor_profile, notes, pairing_whiskey, pairing_brandy, pairing_coffee, pairing_drink)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING *`,
      [
        brand,
        line ?? null,
        vitola ?? null,
        length_mm ?? null,
        ring_gauge ?? null,
        filler ?? null,
        binder ?? null,
        wrapper ?? null,
        origin ?? null,
        strength ?? null,
        flavor_profile ?? null,
        notes ?? null,
        pairing_whiskey ?? null,
        pairing_brandy ?? null,
        pairing_coffee ?? null,
        pairing_drink ?? null,
      ]
    );
    res.status(201).json(withoutPhotoColumns(result.rows[0]));
  })
);

// PUT /api/cigars/:id — kısmi güncelleme (sadece gönderilen alanlar değişir)
const EDITABLE_CIGAR_FIELDS = [
  "brand",
  "line",
  "vitola",
  "length_mm",
  "ring_gauge",
  "filler",
  "binder",
  "wrapper",
  "origin",
  "strength",
  "flavor_profile",
  "notes",
  "draw_score",
  "burn_score",
  "construction_score",
  "finish_score",
  "overall_score",
  "strength_experienced",
  "scoring_notes",
  "duration_minutes",
  "pairing_whiskey",
  "pairing_brandy",
  "pairing_coffee",
  "pairing_drink",
  "is_favorite",
];

router.put(
  "/:id",
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const updates = EDITABLE_CIGAR_FIELDS.filter((field) => field in req.body);

    if (updates.length === 0) {
      return res.status(400).json({ error: "Güncellenecek en az bir alan gönderilmeli" });
    }

    const setClause = updates.map((field, i) => `${field} = $${i + 2}`).join(", ");
    const values = updates.map((field) => req.body[field]);

    const result = await pool.query(
      `UPDATE cigars SET ${setClause}, updated_at = now() WHERE id = $1 RETURNING *`,
      [id, ...values]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Puro bulunamadı" });
    }
    res.json(withoutPhotoColumns(result.rows[0]));
  })
);

// DELETE /api/cigars/:id — cascade ile purchases ve tastings de silinir
router.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const result = await pool.query(`DELETE FROM cigars WHERE id = $1 RETURNING id`, [req.params.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Puro bulunamadı" });
    }
    res.status(204).send();
  })
);

// GET /api/cigars/:id/purchases
router.get(
  "/:id/purchases",
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT * FROM purchases WHERE cigar_id = $1 ORDER BY purchase_date DESC NULLS LAST, id DESC`,
      [req.params.id]
    );
    res.json(result.rows);
  })
);

// POST /api/cigars/:id/purchases — yeni alım kaydı (aynı puronun N'inci alımı olabilir)
router.post(
  "/:id/purchases",
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { source, purchase_date, quantity, unit_price, box_code, reference_url } = req.body;

    if (!quantity || Number(quantity) <= 0) {
      return res.status(400).json({ error: "quantity zorunlu ve 0'dan büyük olmalı" });
    }

    const cigarExists = await pool.query(`SELECT id FROM cigars WHERE id = $1`, [id]);
    if (cigarExists.rows.length === 0) {
      return res.status(404).json({ error: "Puro bulunamadı" });
    }

    const result = await pool.query(
      `INSERT INTO purchases (cigar_id, source, purchase_date, quantity, unit_price, box_code, reference_url)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING *`,
      [id, source ?? null, purchase_date ?? null, quantity, unit_price ?? null, box_code ?? null, reference_url ?? null]
    );
    res.status(201).json(result.rows[0]);
  })
);

// GET /api/cigars/:id/tastings
router.get(
  "/:id/tastings",
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT * FROM tastings WHERE cigar_id = $1 ORDER BY tasting_date DESC, id DESC`,
      [req.params.id]
    );
    res.json(result.rows);
  })
);

// POST /api/cigars/:id/tastings — yeni tadım kaydı = envanterden 1 adet düşer.
// Kasıtlı olarak sade: sadece tarih + mekan. Puanlama artık tadım başına değil,
// puronun kendisinde tek bir kayıt (bkz. PUT /api/cigars/:id).
router.post(
  "/:id/tastings",
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { tasting_date, location, humidor_id } = req.body;

    const cigarExists = await pool.query(`SELECT id FROM cigars WHERE id = $1`, [id]);
    if (cigarExists.rows.length === 0) {
      return res.status(404).json({ error: "Puro bulunamadı" });
    }

    const result = await pool.query(
      `INSERT INTO tastings (cigar_id, tasting_date, location, humidor_id)
       VALUES ($1, COALESCE($2, CURRENT_DATE), $3, $4)
       RETURNING *`,
      [id, tasting_date ?? null, location ?? null, humidor_id ?? null]
    );

    // Belirli bir humidor'dan içildiyse, o humidor'un dağıtımından 1 düşüyoruz.
    // ÖNEMLİ: cigar_humidor_allocations.quantity üzerinde CHECK (quantity > 0)
    // kısıtı var -- doğrudan "SET quantity = quantity - 1" ile 1'den 0'a UPDATE
    // etmeye çalışmak bu kısıtı ihlal edip hata fırlatıyordu (satır hiç 0 değerle
    // var olamıyor, UPDATE sırasında bile). Önce mevcut miktarı okuyup, 1 veya
    // altındaysa satırı direkt siliyoruz, fazlaysa güvenle 1 azaltıyoruz.
    if (humidor_id) {
      const alloc = await pool.query(
        `SELECT quantity FROM cigar_humidor_allocations WHERE cigar_id = $1 AND humidor_id = $2`,
        [id, humidor_id]
      );
      if (alloc.rows.length > 0) {
        if (Number(alloc.rows[0].quantity) <= 1) {
          await pool.query(
            `DELETE FROM cigar_humidor_allocations WHERE cigar_id = $1 AND humidor_id = $2`,
            [id, humidor_id]
          );
        } else {
          await pool.query(
            `UPDATE cigar_humidor_allocations SET quantity = quantity - 1, updated_at = now()
             WHERE cigar_id = $1 AND humidor_id = $2`,
            [id, humidor_id]
          );
        }
      }
    }

    res.status(201).json(result.rows[0]);
  })
);

// PUT /api/cigars/:id/allocations/:humidorId — bu puronun şu humidordaki adedini
// belirle (satır yoksa oluşturur, varsa üzerine yazar). 0 veya daha az gönderilirse
// satırı tamamen siler -- "satır var = adet > 0" değişmezi hep korunur.
router.put(
  "/:id/allocations/:humidorId",
  asyncHandler(async (req, res) => {
    const { id, humidorId } = req.params;
    const quantity = Number(req.body.quantity);

    if (!Number.isFinite(quantity)) {
      return res.status(400).json({ error: "quantity zorunlu ve sayı olmalı" });
    }

    if (quantity <= 0) {
      await pool.query(`DELETE FROM cigar_humidor_allocations WHERE cigar_id = $1 AND humidor_id = $2`, [id, humidorId]);
      return res.json({ cigar_id: Number(id), humidor_id: Number(humidorId), quantity: 0, removed: true });
    }

    // Elde kalan stoktan fazlasını dağıtamazsın. Bu humidor'un ESKİ değeri hariç
    // diğer tüm humidorlardaki toplam + yeni değer, elimizdeki genel kalan adedi
    // (cigars_with_stock) geçmemeli.
    const stockResult = await pool.query(`SELECT quantity_remaining FROM cigars_with_stock WHERE id = $1`, [id]);
    if (stockResult.rows.length === 0) {
      return res.status(404).json({ error: "Puro bulunamadı" });
    }
    const remaining = Number(stockResult.rows[0].quantity_remaining);

    const otherAllocations = await pool.query(
      `SELECT COALESCE(SUM(quantity), 0) AS total FROM cigar_humidor_allocations WHERE cigar_id = $1 AND humidor_id != $2`,
      [id, humidorId]
    );
    const maxAllowed = remaining - Number(otherAllocations.rows[0].total);

    if (quantity > maxAllowed) {
      return res.status(400).json({
        error: maxAllowed > 0
          ? `En fazla ${maxAllowed} adet dağıtılabilir (toplam ${remaining} kalan, diğer humidorlara zaten ${remaining - maxAllowed} atanmış).`
          : `Elindeki tüm ${remaining} adet zaten başka humidorlara atanmış.`,
      });
    }

    const result = await pool.query(
      `INSERT INTO cigar_humidor_allocations (cigar_id, humidor_id, quantity)
       VALUES ($1, $2, $3)
       ON CONFLICT (cigar_id, humidor_id) DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = now()
       RETURNING *`,
      [id, humidorId, quantity]
    );
    res.json(result.rows[0]);
  })
);

// DELETE /api/cigars/:id/allocations/:humidorId — bu humidor'daki atamayı tamamen
// kaldırır, adet tekrar "boşta" sayılır.
router.delete(
  "/:id/allocations/:humidorId",
  asyncHandler(async (req, res) => {
    const { id, humidorId } = req.params;
    await pool.query(`DELETE FROM cigar_humidor_allocations WHERE cigar_id = $1 AND humidor_id = $2`, [id, humidorId]);
    res.status(204).send();
  })
);

// POST /api/cigars/:id/pairings/generate — mevcut (zaten kayıtlı) bir puronun
// profiline göre 4 pairing önerisini üretip kaydeder. Web ekstraksiyonundan
// FARKLI OLARAK burada URL/web_fetch yok -- sadece elimizdeki profil bilgisiyle
// (brand/line/wrapper/strength/flavor_profile) Claude'a soruyoruz. Hem yeni
// eklenip pairing'i olmayan purolar hem de geriye dönük backfill için kullanılır.
router.post(
  "/:id/pairings/generate",
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!process.env.ANTHROPIC_API_KEY) {
      return res.status(500).json({ error: "ANTHROPIC_API_KEY tanımlı değil — Railway Variables'a ekle" });
    }

    const cigarResult = await pool.query(
      `SELECT brand, line, vitola, wrapper, origin, strength, flavor_profile FROM cigars WHERE id = $1`,
      [id]
    );
    if (cigarResult.rows.length === 0) {
      return res.status(404).json({ error: "Puro bulunamadı" });
    }
    const c = cigarResult.rows[0];
    const title = [c.brand, c.line].filter(Boolean).join(" ");

    const prompt = `Cigar profile:
- Name: ${title || "(unknown)"}
- Vitola: ${c.vitola || "(unknown)"}
- Wrapper: ${c.wrapper || "(unknown)"}
- Origin: ${c.origin || "(unknown)"}
- Strength: ${c.strength || "(unknown)"}
- Flavor profile: ${c.flavor_profile || "(unknown)"}

${PAIRING_INSTRUCTIONS}

Reply with ONLY a JSON object, nothing else:
{${PAIRING_JSON_FIELDS}}`;

    const apiRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": ANTHROPIC_VERSION,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 512,
        messages: [{ role: "user", content: prompt }],
      }),
    });

    if (!apiRes.ok) {
      const errText = await apiRes.text();
      console.error("Anthropic API hatası:", apiRes.status, errText);
      return res.status(502).json({ error: `Claude API isteği başarısız oldu (${apiRes.status})` });
    }

    const data = (await apiRes.json()) as { content?: Array<{ type: string; text?: string }> };
    const fullText = (data.content || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text || "")
      .join("\n");

    const pairings = extractJson(fullText);
    if (!pairings) {
      return res.status(502).json({ error: "Claude'un yanıtından JSON çıkarılamadı", raw: fullText.slice(0, 400) });
    }

    const result = await pool.query(
      `UPDATE cigars
       SET pairing_whiskey = $2, pairing_brandy = $3, pairing_coffee = $4, pairing_drink = $5, updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        pairings.pairing_whiskey ?? null,
        pairings.pairing_brandy ?? null,
        pairings.pairing_coffee ?? null,
        pairings.pairing_drink ?? null,
      ]
    );

    res.json(withoutPhotoColumns(result.rows[0]));
  })
);

export default router;
