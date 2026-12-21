const https = require('https');

const DATABASE_URL =
  process.env.FIREBASE_DATABASE_URL ||
  'https://pokemon-fc2bb-default-rtdb.europe-west1.firebasedatabase.app';

const SETS = [
  { id: 'M2', candidates: ['M2', 'm2'] },
  { id: 'M6', candidates: ['M6', 'm6'] },
  { id: 'M5', candidates: ['M5', 'm5'] },
  { id: 'M4', candidates: ['M4', 'm4'] },
  { id: 'M3', candidates: ['M3', 'm3'] },
  { id: 'M2a', candidates: ['M2a', 'm2a', 'M2A'] },
  { id: 'M1L', candidates: ['M1L', 'm1L', 'm1l'] },
  { id: 'M1S', candidates: ['M1S', 'm1S', 'm1s'] },
  { id: 'M7', candidates: ['M7', 'm7'] }
];

function fetchJson(url) {
  return new Promise((resolve) => {
    https
      .get(url, { headers: { 'User-Agent': 'Monprice-PriceSync/2.0' } }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return resolve(null);
        }
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            resolve(null);
          }
        });
      })
      .on('error', () => resolve(null));
  });
}

function putFirebaseJson(path, data) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${DATABASE_URL.replace(/\/$/, '')}/${path}.json`);
    const body = JSON.stringify(data);

    const req = https.request(
      url,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => {
        let resp = '';
        res.on('data', (chunk) => (resp += chunk));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(resp);
          } else {
            reject(new Error(`Firebase HTTP ${res.statusCode}: ${resp}`));
          }
        });
      }
    );

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function extractCardmarketEur(cm) {
  if (!cm || typeof cm !== 'object') return null;
  const candidates = [
    cm.trend,
    cm.avg30,
    cm.avg7,
    cm.avg,
    cm.low,
    cm['trend-holo'],
    cm['avg30-holo'],
    cm['avg7-holo'],
    cm['avg-holo'],
    cm['low-holo']
  ];
  for (const val of candidates) {
    if (typeof val === 'number' && val > 0) {
      return Number(val.toFixed(2));
    }
  }
  return null;
}

function estimateGradedFromRaw(rawEur) {
  // Estimat i USD ud fra Cardmarket EUR (1 EUR ≈ 1.08 USD)
  const rawUsd = rawEur * 1.08;
  const psa9Usd = Math.max(7, Math.round(rawUsd * 1.45 + 6));
  const psa10Usd = Math.max(16, Math.round(rawUsd * 3.1 + 14));
  return { psa9Usd, psa10Usd };
}

async function fetchSetPrices(setCfg) {
  let setData = null;
  let usedCandidate = null;

  for (const candidate of setCfg.candidates) {
    const res = await fetchJson(`https://api.tcgdex.net/v2/ja/sets/${candidate}`);
    if (res && Array.isArray(res.cards) && res.cards.length > 0) {
      setData = res;
      usedCandidate = candidate;
      break;
    }
  }

  if (!setData) {
    console.log(`[${setCfg.id}] Ikke fundet i TCGdex endnu.`);
    return {};
  }

  console.log(`[${setCfg.id}] Fundet (${usedCandidate}) med ${setData.cards.length} kort — henter priser...`);

  const updates = {};
  const batchSize = 20;

  for (let i = 0; i < setData.cards.length; i += batchSize) {
    const batch = setData.cards.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (c) => {
        const idx = parseInt(String(c.localId || '').replace(/\D/g, ''), 10);
        if (!idx) return;

        const detail = await fetchJson(`https://api.tcgdex.net/v2/ja/cards/${encodeURIComponent(c.id)}`);
        if (!detail || !detail.pricing) return;

        const rawEur = extractCardmarketEur(detail.pricing.cardmarket);
        if (typeof rawEur !== 'number') return;

        const { psa9Usd, psa10Usd } = estimateGradedFromRaw(rawEur);
        const cardKey = `${setCfg.id}-${idx}`;

        updates[cardKey] = {
          rawEur,
          psa9Usd,
          psa10Usd,
          source: 'tcgdex-cardmarket',
          updatedAt: Date.now()
        };
      })
    );
  }

  console.log(`[${setCfg.id}] Hentede priser på ${Object.keys(updates).length} kort.`);
  return updates;
}

async function main() {
  const existingMarket = (await fetchJson(`${DATABASE_URL.replace(/\/$/, '')}/marketPrices.json`)) || {};
  const mergedMarket = { ...existingMarket };
  const today = new Date().toISOString().slice(0, 10);
  let totalUpdated = 0;

  for (const setCfg of SETS) {
    const setPrices = await fetchSetPrices(setCfg);

    for (const [cardKey, next] of Object.entries(setPrices)) {
      const prev = existingMarket[cardKey] || {};
      const history = prev.history && typeof prev.history === 'object' ? { ...prev.history } : {};

      // Bevar gårsdagens pris i history, hvis den endnu ikke er gemt
      if (typeof prev.rawEur === 'number' && typeof prev.updatedAt === 'number') {
        const prevDate = new Date(prev.updatedAt).toISOString().slice(0, 10);
        if (!history[prevDate]) {
          history[prevDate] = prev.rawEur;
        }
      }

      // Tilføj dagens pris
      history[today] = next.rawEur;

      // Behold kun de seneste 60 dages historik
      const dates = Object.keys(history).sort();
      while (dates.length > 60) {
        delete history[dates.shift()];
      }

      // Sæt prevRawEur ud fra den tidligere pris
      let prevRawEur = typeof prev.prevRawEur === 'number' ? prev.prevRawEur : null;
      if (typeof prev.rawEur === 'number' && Math.abs(prev.rawEur - next.rawEur) >= 0.005) {
        prevRawEur = prev.rawEur;
      } else if (prevRawEur === null && dates.length >= 2) {
        prevRawEur = history[dates[dates.length - 2]];
      }

      mergedMarket[cardKey] = {
        ...next,
        ...(typeof prevRawEur === 'number' ? { prevRawEur } : {}),
        history
      };

      totalUpdated++;
    }
  }

  if (totalUpdated > 0) {
    await putFirebaseJson('marketPrices', mergedMarket);
  }

  await putFirebaseJson('marketPricesMeta', {
    lastRunAt: Date.now(),
    updatedCardsCount: totalUpdated,
    source: 'TCGdex Cardmarket'
  });

  console.log(`Færdig! Opdaterede i alt ${totalUpdated} kort i Firebase.`);
}

main().catch((err) => {
  console.error('Fejl under prisopdatering:', err);
  process.exit(1);
});
