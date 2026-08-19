# Deploy — Vercel

Repo hazır: `next build` temiz, commit `a832012`, `.env.local` git dışında.

## Gerekli environment variable'lar

Vercel'de **Production, Preview, Development** üçüne de eklenmeli:

| Ad | Değer |
|---|---|
| `THEGRAPH_API_KEY` | The Graph Studio API anahtarınız |
| `UNISWAP_V3_SUBGRAPH_ID` | `5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV` |

Değerler `.env.local` dosyanızda duruyor. `NEXT_PUBLIC_` öneki **kullanmayın** —
anahtar tarayıcı paketine gömülür ve herkese açılır.

`BASE_SEPOLIA_*` değişkenleri Vercel'e **girilmemeli**. Deploy edilen uygulama
salt-okunur; imzalama anahtarının sunucuda hiçbir işi yok.

## Yol A — Vercel CLI (en kısa)

```bash
cd ~/Desktop/uniswaproject
npx vercel login          # tarayıcı açılır
npx vercel link           # proje oluştur/bağla
npx vercel env add THEGRAPH_API_KEY production
npx vercel env add UNISWAP_V3_SUBGRAPH_ID production
npx vercel --prod
```

## Yol B — GitHub + Vercel dashboard

```bash
cd ~/Desktop/uniswaproject
gh repo create uniswap-v3-range-advisor --private --source=. --push
```

Sonra vercel.com → Add New Project → repo'yu import et → Environment Variables
bölümüne yukarıdaki ikisini gir → Deploy.

## Deploy sonrası doğrulama

```bash
curl -s "https://<domain>/api/advice/0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640" | head -c 400
```

Beklenen: `"status":"available"`, `"source":"subgraph"`, dokuz bant.

Hata alırsanız kod adı sorunu söyler:
- `CONFIG_ERROR` → env variable girilmemiş veya anahtar reddedildi
- `SCHEMA_MISMATCH` → subgraph ID yanlış
- `STALE_SUBGRAPH` → subgraph geride kalmış

## Bilinen davranış

İlk istek ~10-15 sn sürer (365 günlük veri, 13 paralel pencere). Sonraki
istekler CDN cache'inden gelir (`s-maxage=3600`). `/api/advice` rotasında
`maxDuration = 60` ayarlı.
