# Deploying Models

Host claim olduktan sonra model deploy etmek için iki yol var:

1. **Host detail** sayfasından tek bir slice'a tek bir deployment.
2. **Pools → Bulk deploy** ile aynı modeli birden çok host'a tek seferde.

## Model kataloğu

`Device Center → Model Marketplace` curated kataloğu kartlar halinde gösterir. Her kart:

- Modality (LLM / Embedding / Rerank / STT / TTS / OCR / Moderation; "Decision" bir sohbet modelinin Decision API için sunulmasıdır)
- Vendor, license, HF repo id
- Minimum + önerilen VRAM
- Compute capability gereksinimi (8.0+ = A100, 7.5+ = T4 ve üzeri, …)
- Supported platforms (NVIDIA / Apple Silicon / CPU)
- Available runtimes (vLLM / TGI / Ollama / TEI / …)

Filtreler (modality + accelerator + search box) hedef kartı bulmana yardımcı olur.
Sadece görüntülemek içindir; deploy butonu yok — deploy host context'i gerektirir.

## GPU'suz host ve LLM dışı modeller

- **Runtime otomatik seçilir**: NVIDIA olmayan bir host'ta `speaches` / `tei` yerine `speaches-cpu` / `tei-cpu` gelir; CUDA imajı listede görünmez. NVIDIA'da CUDA imajı varsayılandır.
- **Embedding / rerank** → TEI (`BAAI/bge-m3`, `bge-reranker-v2-m3`, …); Mac'te embedding → MLX, agent'ın embedding sunucusu ([Mac ve MLX](./mac-mlx#embedding-modelleri)). Rerank'te Model Hub `/rerank` çağırır; havuz proxy'si TEI'nin `texts`/skor dizisi biçimine çevirir.
- **STT / TTS** → Speaches. Speaches modeli kendiliğinden indirmez: agent, container açıldıktan sonra `POST /v1/models/{model}` ile modeli kurar ve deployment bitince tamamlanır. Ağırlıklar host cache'inde kalır. CPU'da Whisper yavaştır (Large v3 için 8 çekirdekte kabaca gerçek zamanlı, tahmin); hız için Whisper Small seç. STT/TTS/OCR çağrılarında proxy yanıt başlığını 10 dakikaya kadar bekler.
- **OCR** → Model Hub'ın görsel-model yolu: sayfalar `/v1/chat/completions`'a görsel olarak gider. NVIDIA'da vLLM + Qwen 2.5 VL 7B, CPU/Mac'te Ollama + Qwen 2.5 VL 3B.
- **Decision** → "Ne sunuyor" alanında *Decision* seç ya da yayınlanmış bir sohbet havuzunu *Decision* olarak yayınla. Yalnızca JSON şemasını zorlayan runtime'larda (vLLM, Ollama) kabul edilir; MLX/TGI/custom reddedilir.
- Aynı host'ta aynı imajdan ikinci bir model açılırsa host portu kayar, container içi port imajın kendi portu olarak kalır. Tanınmayan bir custom image için bu yapılamaz ve sunucu hata verir.
- **Moderation** → CPU ve GPU host'larda çalışır. Kütüphanede iki aile var: **Cognipeer Guardrail BERT small** (Hugging Face Text Embeddings Inference ile; CPU imajı ve CUDA imajı; yaklaşık 2 GB RAM, model cache'inde yaklaşık 0,5 GB disk) ve **Qwen3Guard-Gen** (CPU'da Ollama ile 0.6B GGUF, NVIDIA'da vLLM ile 4B). Adım adım:
  1. Host'ta kütüphaneden modeli seç; runtime host'a göre otomatik gelir (CPU host'ta `tei-cpu` / `ollama`, NVIDIA host'ta `tei` / `vllm`) ve deploy et.
  2. Deployment'ı bir havuza koy ve havuzu Model Hub'a **Moderation** modality'siyle yayınla; Models'ta `moderation` kategorisinde bir model oluşur.
  3. Guardrail'de Moderation politikası oluştur, detector olarak **Moderation model**'i seç ve bu modeli göster.
  Bu modeller OpenAI'nin `/v1/moderations` biçimini kendileri konuşmaz; havuz proxy'si bu çağrıyı modelin kendi API'sine (`/predict` ya da `/v1/chat/completions`) çevirir ve OpenAI moderasyon cevabıyla döner. Politikada yalnızca zarar kategorileri (taciz, nefret, cinsel, şiddet, kendine zarar, yasa dışı; Qwen3Guard'da ayrıca kişisel veri) kullanılır; Guardrail BERT small'un prompt-shield etiketleri (jailbreak, prompt injection, veri sızdırma) bu yoldan raporlanmaz.
- Görüntü (image) modelleri henüz yok: CPU'da çalışan, OpenAI `/v1/images/generations` sunan bakımlı bir sunucu doğrulanamadı.

## Tek-host deploy

Host detail (`Device Center → Overview → host adına tıkla`):

1. **Deploy model** butonuna bas.
2. Model picker'dan model seç. Sadece host accelerator'ıyla uyumlu modeller gelir.
3. **Runtime** seç (vLLM / TGI / Ollama / custom). Library'de tanımlı olanlar otomatik
   gelir.
4. **Slice** seç. Sadece o anda boş slice'lar gelir. Model tek GPU'ya sığmıyorsa birkaç GPU'ya yay:
   bkz. [Multi-GPU modeller](./multi-gpu).
5. **Deployment name** — sonradan kolay tanımak için (örn. `qwen2.5-7b-test`).
6. **Deploy** → console agent'a `apply-deployment` komutu basar.

Akış:

```
console enqueue ──▶ agent long-poll alır ──▶ docker pull <image>
       │                                            │
       └── apply-deployment payload                  ▼
                                              docker run --gpus device=<slice>
                                                     │
                                                     ▼
                                              container healthy 200/health
                                                     │
                                                     ▼
                                       agent event: deployment-state-changed=healthy
                                                     │
                                                     ▼
                              console auto-register IInferenceServer (monitoring)
```

İlk pull genelde dakikalar sürer (vLLM image ~10GB). Status `pulling → starting → healthy`
yolunu izler. `unhealthy` veya `failed` görürsen → host detail'de **lastError** alanını oku.

## Custom (library'de yoksa)

Library'de istediğin model yoksa: aynı modal'da **Custom** seçeneği (henüz UI'da değil —
şimdilik direkt host detail'de **Deploy** formundaki tüm alanları doldur) yerine
`POST /api/device-center/hosts/:hostId/deployments` ile elle yarat:

```bash
curl -X POST https://console.example.com/api/device-center/hosts/<hostId>/deployments \
  -H "cookie: $CONSOLE_COOKIE" \
  -H "content-type: application/json" \
  -d '{
    "name": "my-finetune-v1",
    "sliceUuid": "<slice-uuid>",
    "runtime": "vllm",
    "image": "vllm/vllm-openai:v0.21.0",
    "modelName": "my-org/my-finetune",
    "args": ["--model", "my-org/my-finetune", "--gpu-memory-utilization", "0.9"],
    "env": { "HUGGING_FACE_HUB_TOKEN": "hf_..." },
    "port": 8000,
    "healthPath": "/health"
  }'
```

## Health check

vLLM/TGI/TEI `GET /health` → 200 dönerse healthy. Agent her tick'te (15s) probe atar.
Container OOM olur ya da exit ederse → `unhealthy → failed`.

**vLLM yaygın hatalar:**

- `CUDA out of memory` — `--gpu-memory-utilization` çok yüksek, veya model VRAM'e sığmıyor. Library'deki `minVramGiB` değerini kontrol et.
- `Repository not found` — HF repo gated; deployment env'ine `HUGGING_FACE_HUB_TOKEN` koy.
- `OSError: ...flash_attn...` — image tag'i ile model arası uyumsuz; vLLM image'ını güncelle.

Log'a bakmak için **Open terminal → deployment-exec** modu ile container'a gir, ya da
host üstünde `docker logs cognipeer-llm-<deploymentId>`.

## Otomatik kayıtlar (Healthy olunca)

Deployment **healthy** geçtiği anda console otomatik olarak:

- **IInferenceServer** kaydı oluşturur. `Inference Monitoring` sayfası bundan sonra
  `num_requests_running`, `gpu_cache_usage_percent`, throughput vs. metric'leri çekmeye başlar.
- Pool'a üye değilse Model Hub'da otomatik IProvider/IModel kaydı **oluşturulmaz**
  (kasıtlı). Bu kayıt için pool yarat ve **Publish** et — bkz. [Pools](./pools).

## Stop / delete

- **Stop** — desired state = stopped. Container durur, slice serbest kalır,
  inference server kaydı silinir. DB kayıt durur ama deployment row kalır.
- **Delete** — `remove-deployment` agent'a basılır, slice serbest, DB row da silinir.

Stop sonrası tekrar başlatmak için (henüz UI yok): `PATCH .../deployments/:id` ile
`desiredState=running` (gelecek versiyonda buton eklenecek).

## Sonraki adım

→ [Pools & Load Balancing](./pools) — aynı modeli N host'a koy, tek endpoint.
