# FAQ

## Genel

### Device Center ne için var?

Kendi GPU makinelerini bir SaaS gibi yönetebilesin diye. Onboarding, deployment,
load-balancing, MIG, terminal — hepsi tek UI.

### On-premise mi cloud mu?

İkisi de. Console + agent self-hosted çalışır. Agent'lar console'a outbound HTTP/HTTPS
ile bağlanır → firewall arkası fine, NAT fine.

### Multi-tenant mı?

Console multi-tenant. Her tenant'ın kendi host'ları, pool'ları, model'leri var.
Cross-tenant istek geçmez.

### Hangi GPU'ları destekler?

- **NVIDIA** (tam destek) — Turing+ (T4, V100, A10, A100, H100, L4, vs.). MIG sadece A100/H100/H200/B100.
- **Apple Silicon** — M1/M2/M3/M4, MLX ile GPU'da ([Mac ve MLX](./mac-mlx)). Docker runtime'ları (Ollama vb.) Mac'te CPU'da çalışır; vLLM/TGI çalışmaz.
- **AMD ROCm** — placeholder, henüz adapter yok.
- **CPU-only** — GPU'suz makinede (Docker yeterli) küçük sohbet modelleri (Ollama), embedding, rerank, ses (STT/TTS) ve OCR çalışır; yavaştır ama çalışır. Bkz. "GPU'suz makinede hangi modeller çalışır?".

### Hangi runtime'lar?

Curated:
- **vLLM** — büyük modeller, tool calling, streaming. Sadece NVIDIA.
- **TGI** (HuggingFace) — alternatif LLM runtime. Sadece NVIDIA.
- **MLX** (`mlx_lm.server`) — Apple Silicon GPU; Docker'sız, agent'ın yönettiği yerel süreç.
- **Ollama** — dev ve CPU için (sohbet, küçük görsel/OCR modeli).
- **TEI** (Text Embeddings Inference) — embedding ve rerank modelleri. `tei` (CUDA) ve `tei-cpu` imajı.
- **Speaches** — STT (faster-whisper) ve TTS (Kokoro). `speaches` (CUDA) ve `speaches-cpu` imajı.

Custom runtime kullanmak için: model library JSON'ına yeni entry ekle veya host detail'de **Custom** runtime seç.

### Tek model birkaç GPU'ya yayılabilir mi?

Evet: aynı makinenin 2 ile 8 tam GPU'suna (vLLM, TGI, Ollama ve custom runtime). Hangi bölünmeyi seçeceğin,
özel/paylaşımlı GPU ve hata kodları için bkz. [Multi-GPU modeller](./multi-gpu). Birden çok **makineye**
yayılma yok.

### GPU'suz makinede hangi modeller çalışır?

Müşteri kendi makinesinde (GPU'suz Linux, ya da Docker'lı Mac) şunları çalıştırabilir; hepsi BYO model, kredi harcanmaz ve Model Hub'dan normal modeller gibi kullanılır:

| Tip | Model | Runtime | Not |
| --- | --- | --- | --- |
| Embedding | BGE-M3, BGE Large, Qwen3-Embedding | `tei-cpu` | Linux/amd64. TEI imajı arm64 değil; Mac'te embedding MLX ile GPU'da çalışır ([Mac ve MLX](./mac-mlx#embedding-modelleri)). |
| Rerank | BGE Reranker v2 M3, BGE Reranker Base | `tei-cpu` | Aynı kısıt (amd64). |
| STT | Whisper Large v3, Whisper Small | `speaches-cpu` | amd64 ve arm64 (Mac dahil). |
| TTS | Kokoro | `speaches-cpu` | amd64 ve arm64. |
| OCR | Qwen 2.5 VL 3B | Ollama | Görsel model; sayfa başına onlarca saniye. |
| Karar (decision) | Ollama'daki bir sohbet modeli | Ollama | Bkz. aşağıda. |

GPU'suz host'ta ekran `-cpu` imajını kendisi seçer; CUDA imajı listede görünmez. API'den CUDA imajı gönderirsen sunucu reddeder ve CPU şablonunun adını söyler.

### Whisper CPU'da ne kadar yavaş?

Yavaştır; ama çalışır. Kaba bir tahmin (ölçüm değil): Whisper Large v3, 8 çekirdekli bir CPU'da `int8` ile gerçek zamana yakın hızda, yani 10 dakikalık ses için kabaca 10 dakika sürer. Hız için **Whisper Small** kullan: aynı donanımda birkaç kat hızlıdır, doğruluğu daha düşüktür. Çağrı uzun sürebilir; havuz proxy'si STT/TTS/OCR için yanıt başlığını 10 dakikaya kadar bekler (sohbet için 30 sn).

### İlk istek neden bekliyor / modeli kim indiriyor?

Speaches 0.8.x modeli kendiliğinden indirmez; agent container başladıktan sonra Speaches'ın `POST /v1/models/{model}` çağrısıyla modeli kurar ve deployment ancak bu bitince tamamlanır (indirme süresi model boyutuna bağlı). Ağırlıklar host'taki model cache'inde tutulur: container yeniden yaratılırsa tekrar indirilmez. TEI kendisi indirir; aynı cache'e yazar.

### Rerank Model Hub'dan nasıl çalışır?

Model Hub'ın OpenAI-uyumlu rerank adaptörü `<base>/rerank` çağırır (`documents`, `top_n`). TEI ise `/rerank` yolunda `texts` bekler ve skor dizisi döner. Havuz proxy'si iki yönde çevirir; sen Model Hub'da `rerank` kategorisindeki modeli normal kullanırsın.

### Model "decision" olarak sunulabilir mi?

Evet, yeni bir sunucu gerekmez: sohbet modelini "Ne sunuyor = Karar" ile deploy et, ya da yayınlanmış bir sohbet havuzunu havuz ekranından `decision` olarak yayınla (aynı provider altında ikinci bir model oluşur). Decision çalışma zamanı modelden JSON şemalı yanıt ister, bu yüzden yalnızca şemayı zorlayan runtime'larda kabul edilir: **vLLM** ve **Ollama**. MLX, TGI ve custom image'larda reddedilir.

## Lisans & maliyet

### Agent kaynak kodu açık mı?

Evet, AGPL-3.0. `packages/gpu-agent/` altında.

### Cloud egress maliyeti?

Agent ↔ console arası heartbeat (15s'de bir, ~1KB) + pool proxy trafiği. On-prem'de
internal network. Cloud'da: aynı region'da host'lar olursa ücretsiz; cross-region
egress sayılır.

## Onboarding

### Tek seferde 50 makineyi onboard edebilir miyim?

Evet. Fleet token bir kez üret, cloud-init template'ine `install.sh` komutunu
embed et, hepsi paralel bağlanır. UI'da bulk claim. Test edilmiş üst sınır: 64
host/single tenant.

### Agent reboot sonrası tekrar handshake yapar mı?

Hayır. Agent token `/var/lib/cognipeer-gpu-agent/agent-token` dosyasında persisted.
Reboot sonrası direkt heartbeat'e başlar.

### Network değişirse?

`serviceAddress` agent'ın preferred IP'sini önerir. Host detail → Edit ile değiştirebilirsin.
Pool proxy bu adresi kullanır — yanlış IP = pool 502 hataları.

## Modeller

### "Custom model" deploy nasıl?

İki yol:

1. **Library'ye ekle** — `src/modules/device-center/data/gpu-model-library.json`'a entry ekle, console restart, UI'da görünür.
2. **Tek seferlik custom deploy** — host detail'de Deploy formu, runtime = `custom`, image + args manuel.

### HF private repo çekiyor mu?

Deployment env'ine `HUGGING_FACE_HUB_TOKEN=hf_...` koy. vLLM container'ı kullanır.

### Quantize (AWQ/GPTQ) destekli mi?

vLLM image'ı destekliyor → library entry'inde `quantization` array'inde belirt
+ args'a `--quantization awq` ekle.

### Embedding/rerank/STT/TTS/OCR modelleri vLLM ile çalışır mı?

Embedding ve rerank için **TEI**, STT ve TTS için **Speaches** kullanılır; her biri CUDA ve
CPU imajıyla gelir. OCR, Model Hub'ın görsel-model (VLM) yoluyla çalışır: sayfalar
`/v1/chat/completions`'a görsel olarak gider; NVIDIA'da vLLM (Qwen 2.5 VL 7B), CPU/Mac'te
Ollama (Qwen 2.5 VL 3B) sunar. OpenAI API'si konuşmayan bir sunucu Model Hub'a kaydedilmez.

### Aynı host'ta iki Speaches/TEI container'ı çalışır mı?

Evet. İkinci container'ın host portu bir yukarı kayar (örn. 8001); container içindeki port
imajın kendi portu olarak kalır ve agent ikisini ayrı eşler. Kütüphanenin tanımadığı bir
custom image için bu mümkün değildir (içindeki port değiştirilemez): sunucu bu durumda hata
verir.

## Pool

### Bir deployment iki pool'da olabilir mi?

Evet. Aynı model için "production" + "canary" pool'ları kurarsan, bir deployment'ı
ikisinde de bulundurabilirsin.

### Pool member'ı drain etmeden çıkarsam ne olur?

Container çalışmaya devam eder. Pool ona artık trafik göndermez. UI'da görünmez
ama `Inference Monitoring`'de yine metric çeker. Stop'lamak istersen deployment'ı stop et.

### Sticky session var mı?

Phase 1 yok. Her istek bağımsız routed. Roadmap: `X-Session-Id` header → consistent
hashing.

### Pool delete ettim, deployment'lar gidiyor mu?

Hayır. Pool kaydı silinir, deployment'lar bağımsız çalışmaya devam eder. Onları da
silmek istersen tek tek `Stop` + `Delete`.

## MIG

### Reconfigure ne kadar sürer?

5-30 saniye. In-flight istek koruması yok (Phase 1) — drain ve yeniden yarat.

### MIG'i devre dışı bırakma destekli mi?

Evet, "Disable MIG (full GPU)" preset'i. Bound deployment'lar drain edilir, MIG
mode kapanır, GPU tekrar tek slice olarak görünür.

### Aynı GPU'da farklı MIG profilleri olabilir mi?

Hayır. NVIDIA driver tek bir GPU'da homojen profil ister. Farklı boyut için ayrı
GPU'lar kullan. (Library'de bunu açıklayan UI hint planlı.)

## Terminal

### vim / htop çalışıyor mu?

Phase 1: hayır (no PTY). Roadmap: node-pty + xterm.js.

### Audit kayıt komut bazında mı?

Şu an session-açılışı bazında. Her keystroke audit'e yazılmıyor. Roadmap: line-by-line
audit.

### Terminal kapanırken container ne olur?

Sandbox modu:
- `host` — sh process ölür, sistem etkilenmez.
- `docker-debug` — ephemeral container --rm ile kalkar, çıkışta silinir.
- `deployment-exec` — exec session ölür, target container çalışmaya devam eder.

## Console / API

### Pool endpoint Bearer token nereden gelir?

Model Hub'ın kullandığı token, pool publish edildiğinde otomatik mint edilir ve Provider'a
yazılır. Kendi uygulamandan çağırmak için `Tokens` sayfasından pool'un publish edildiği
projeye bağlı bir tenant API token üret. Başka projenin token'ı ve publish edilmemiş bir
pool 403 alır ([Yetkilendirme](/guide/authorization#gpu-pool-endpoints)).

### REST endpoint dokümanı nerede?

`docs/api/device-center.md` (gelecek versiyonda). Şimdilik: OpenAPI dosyasında `device-center`
prefix'li path'lere bak.

### Webhook desteği?

Yok. `Alerts` modülü ile pool/deployment unhealthy olduğunda webhook'a notify edilebilir.

## Veri & migration

### Tüm fleet'i başka bir tenant'a taşımak mümkün mü?

Hayır. Host'lar tenant-scoped. Reissue + reclaim yapman gerekir.

### Console'u upgrade ederken agent'lar etkilenir mi?

Hayır. Eski agent çalışmaya devam eder; yeni feature'lar (yeni command kind'ları) yeni
agent gerektirir.

### Tenant silmek host'ları temizler mi?

Evet, cascade. Pool/deployment/host kayıtları DB'den silinir. Ama remote agent
hâlâ koşar — manuel `systemctl stop cognipeer-gpu-agent`.
