# Birden çok GPU'ya yayılmış model

Bir model tek GPU'nun belleğine sığmıyorsa, onu **aynı makinenin birkaç GPU'suna** bölebilirsin.
Console bunu tek bir deployment olarak yönetir: listede tek satır, tek endpoint, tek log.
Arka planda grubun tüm GPU'larını tutar.

## Ne zaman kullanılır

- Modelin ağırlıkları tek GPU'nun bütçesini aşıyor. Bütçe = GPU belleği × `--gpu-memory-utilization`.
- Aynı model hem tek GPU'ya sığıyorsa hem de yayılabiliyorsa, **tek GPU kullan**: GPU'lar arası
  iletişim hızı düşürür. Yaymak yalnız sığmayan modeller içindir.
- Aynı modelin birden çok kopyası lazımsa bu sayfa değil [Pools](./pools) (Bulk deploy) gereklidir.
  Her kopya ayrıca kendi GPU grubuna yayılabilir (UI'da **Kopya başına GPU**).

## Gereksinimler

- NVIDIA GPU'lu Linux host ve **güncel agent**. Eski agent grup çalıştıramaz; console agent'ın
  güncellenmesini ister (API: `409 gpu-group-agent-too-old`).
- Host **online** olmalı.
- **2 ile 8 arasında tam GPU**, hepsi **aynı makinede**. MIG dilimi üye olamaz.
- Aynı GPU modeli: bellekleri en fazla %2 farklı, aynı compute capability ana sürümü. Bellek aynı ama
  ürün adı farklıysa grup kurulur, "hız en yavaş karta göre olur" uyarısı çıkar.
- Runtime: vLLM, TGI, Ollama veya custom (aşağıdaki tablo). MLX olmaz: Mac'in tek GPU'su vardır.

## UI'dan

**Run a model** akışında yerleştirme adımında **Tek modeli birkaç GPU'ya yay** (Spread one model across
several GPUs) seç:

1. Makineyi seç, GPU'ları işaretle. Yalnız tam GPU'lar listelenir; her birinin boş belleği ve kimin
   kullandığı görünür.
2. **Bölme** bölümü modelin desteklediği bölünmeleri listeler. **Önerilen** hazır gelir. Kendin seçmek
   için **Bölmeyi kendiniz seçin**.
3. **Özel GPU'lar** anahtarını belirle (aşağıda).
4. Kontrol kartı GPU başına ağırlığı, KV alanını, kaç eşzamanlı isteğe yeteceğini ve GPU bağlantısını
   (**GPU bağlantısı**) gösterir. `insufficient` ise Deploy kapalıdır; kart ne yapılabileceğini söyler
   (kaç GPU daha, quantize).
5. **Deploy**.

Sonuç tek satırdır: "N GPU'ya yayıldı". Makine sayfasında üyelerin hepsinde aynı deployment görünür.

## API'den

```bash
curl -X POST https://console.example.com/api/device-center/hosts/<hostId>/deployments \
  -H "cookie: $CONSOLE_COOKIE" \
  -H "content-type: application/json" \
  -d '{
    "name": "llama-70b",
    "runtime": "vllm",
    "image": "vllm/vllm-openai:v0.21.0",
    "modelName": "meta-llama/Llama-3.3-70B-Instruct",
    "sliceUuids": ["GPU-aaaa...", "GPU-bbbb...", "GPU-cccc...", "GPU-dddd..."],
    "tensorParallelSize": 4,
    "pipelineParallelSize": 1,
    "shmSizeMiB": 16384,
    "exclusive": true,
    "args": ["--model", "meta-llama/Llama-3.3-70B-Instruct", "--max-model-len", "16384"]
  }'
```

- `sliceUuids`: üye GPU'lar (tam GPU'nun slice uuid'si GPU'nun kendi uuid'sidir). Sıra rank sırasıdır;
  `sliceUuid` verirsen ilk üye olmalıdır.
- `tensorParallelSize` × `pipelineParallelSize` = GPU sayısı olmalı. İkisi de yoksa
  `tensorParallelSize` = GPU sayısı, `pipelineParallelSize` = 1 alınır.
- `shmSizeMiB` (isteğe bağlı): konteynerin paylaşılan belleği. Varsayılan 16 GiB, ama host RAM'inin
  yarısıyla sınırlı. Bu bir üst sınırdır; önceden ayrılmaz.
- `exclusive` (isteğe bağlı, varsayılan `true`).
- Başarı: `201`, gövdede `deployment` ve (varsa) `warnings`. Hata: `{ "error": "...", "code": "..." }`;
  istek yanlışsa `400`, filo durumu engelliyorsa `409`. Kodlar aşağıda.

vLLM'de `--tensor-parallel-size`, `--pipeline-parallel-size` ve `--distributed-executor-backend` args'a
console tarafından eklenir; kütüphane şablonlarındaki `{{gpuCount}}` tensor boyutuyla dolar. Args'ta
grupla çelişen bir değer varsa istek `400 gpu-group-flag-conflict` ile reddedilir.

## Kaç GPU, hangi bölünme

Her GPU kendi belleğinin `--gpu-memory-utilization` kadarını ister (vLLM bunu **GPU başına** uygular) ve
o kadarı boş değilse başlamaz. Ağırlıklar GPU'lara yaklaşık eşit dağılır; her GPU ayrıca sabit bir yük
taşır (CUDA bağlamı ve NCCL için yaklaşık 2 GiB, bir tahmin). Geri kalan KV cache'e gider.

- **Tensor paralel (TP)**: her katman GPU'lara bölünür; GPU'lar her adımda birbiriyle konuşur.
  Hızlı bağlantı ister. Modelin attention head sayısı TP'ye **tam bölünmeli**
  (vLLM: `Total number of attention heads (X) must be divisible by tensor parallel size (Y)`).
  KV head sayısı için: TP KV head sayısından küçükse ona bölünmeli, büyükse KV head sayısı TP'ye
  bölünmeli (bu durumda KV cache GPU'larda kopyalanır, bellek harcar; kart uyarır).
- **Pipeline paralel (PP)**: katmanlar GPU'lara sırayla dizilir. Eşit olmayan bölünmeyi kabul eder
  (örneğin 6 GPU). Tek bir isteği hızlandırmaz (token aşamalardan sırayla geçer); aynı anda birçok
  istek olunca verimi artırır. Yalnız vLLM'de var, ve modelin PP desteği olmalı.
- **TP × PP = GPU sayısı.** Örnek: 8 GPU için TP 8, TP 4 × PP 2, TP 2 × PP 4 veya PP 8.
- **Önerilen bölünmeyi kullan.** Bağlantı NVLink ise büyük TP, PCIe ise PP'yi öne alır.
- Bölünemeyen sayılar (7 GPU ve 64 head'li model gibi): PP kullan, ya da GPU'ların bir kısmını kullan;
  kart **N GPU kullan** önerir. Kalan GPU'lar boşta kalır.

## Özel mi paylaşımlı mı

| `exclusive` | Ne olur |
|---|---|
| `true` (varsayılan) | Üye GPU'lar tam tutulur; üzerinde başka model çalışmaz. Grup, çalışan bir modeli olan GPU'yu **almaz** (`gpu-group-member-busy`). |
| `false` | Başka modeller bu GPU'ları boş bellek elverdiği sürece paylaşabilir. Grup her üyeden `utilization × bellek` ister; boş bellek yetmiyorsa `409 gpu-group-member-memory`. |

Çalışan **özel** bir grubun GPU'sunu hiçbir şey alamaz (`gpu-group-member-claimed`), tek GPU'luk
deployment bile.

## PCIe mi NVLink mi

Agent, 2+ GPU'lu makinede GPU çiftlerinin bağlantısını okur (`nvidia-smi topo -m` ve
`nvidia-smi topo -p2p r`) ve makine sayfasında **GPU bağlantısı** olarak gösterir:

| Değer | Anlamı |
|---|---|
| NVLink | Çiftler NVLink ile bağlı. Büyük TP uygundur. |
| PCIe (peer-to-peer) | GPU'lar PCIe üzerinden birbirinin belleğini okuyabilir. TP 4 ve üstü yavaşlayabilir; PP genelde hızlıdır. |
| PCIe (peer-to-peer yok) | Bir çift doğrudan konuşamaz; NCCL veriyi host belleği (`/dev/shm`) üzerinden geçirir. Agent bu durumda `NCCL_P2P_DISABLE=1` koyar. |
| unknown | Okunamadı. Bir varsayım yapılmaz; hiçbir şey engellenmez. |

Bağlantı **yalnız öneri ve NCCL ayarını** etkiler, grubu engellemez. Her makinede çalışır.
Hız tahmini bağlantıya göre değişir ve gerçek donanımda henüz kalibre edilmedi.

## Runtime desteği

| Runtime | Nasıl bölünür | Console ne ekler | Bilmen gerekenler |
|---|---|---|---|
| **vLLM** | TP, PP veya TP × PP | `--tensor-parallel-size`, PP > 1 ise `--pipeline-parallel-size`, sen seçmediysen `--distributed-executor-backend mp` | `--data-parallel-size` ve `--prefill-context-parallel-size` 1 olmalı (kopya sayısı grup değildir). |
| **TGI** | Yalnız TP | `--num-shard N` | PP yok. `--sharded false` reddedilir. TGI, attention head **ve** key/value head sayısının N'e bölünmesini ister (KV kopyalamaz). |
| **Ollama** | Ollama kendi karar verir (katman bölme); TP/PP ayarı yok | Hiçbir şey | Model tek GPU'ya sığıyorsa **o tek GPU'ya** yüklenir, diğer üyeler boşta kalır ama grup onları tutar. Sığmıyorsa katmanlar GPU'lara yayılır. Her zaman yaymak için deployment env'ine `OLLAMA_SCHED_SPREAD=1` koy. Grup TP = GPU sayısı, PP = 1 olarak kaydedilir. |
| **custom** | Image ve args senin | Hiçbir şey | GPU'lar, paylaşılan bellek ve NCCL env'i konteynere ulaşır; paralellik bayraklarını sen yazarsın. `{{gpuCount}}` tensor boyutuyla dolar. Herhangi bir TP × PP kabul edilir. |
| MLX | — | — | Reddedilir (`gpu-group-runtime-unsupported`). |

## Örnek: 100 GB'lık model, 24 GB'lık kartlar

Model: 100 GiB FP16 ağırlık. Kartlar: 24 GiB. `--gpu-memory-utilization 0.90` (bütçe kart başına
21,6 GiB). Sabit yük GPU başına 2 GiB.

| GPU | Bölünme | Ağırlık / GPU | KV alanı / GPU | Sonuç |
|---|---|---|---|---|
| 2 | TP 2 | 50 GiB | −30,4 GiB | **Yetmez**: ağırlık bütçenin iki katı |
| 4 | TP 4 | 25 GiB | −5,4 GiB | **Yetmez**: 4 × 21,6 GiB = 86,4 GiB, ağırlık 100 GiB |
| 6 | TP 2 × PP 3 | 17,5 GiB | 2,1 GiB (havuz ≈ 41 bin token) | **Sıkışık**: 32k bağlamda `tight`, 16k bağlamda sığar |
| 8 | TP 8 | 12,5 GiB | 7,1 GiB (havuz 56,8 GiB ≈ 186 bin token) | **Sığar** |
| 8 | TP 4 × PP 2 | 13,1 GiB | 6,5 GiB (havuz 51,8 GiB ≈ 170 bin token) | **Sığar** |

Aynı model 8 GPU'da `--gpu-memory-utilization 0.85` ile 47,2 GiB KV havuzu verir. Pipeline bölünmesinde
ilk ve son aşama gömme ve çıkış katmanlarını taşıdığı için ağırlık %5 fazla hesaplanır. "Toplam boş bellek
modelden büyük" yetmez: her GPU'da ağırlık payı, sabit yük ve KV alanı ayrı ayrı sığmalıdır.

Bu sayılar bir hesaptır; sabit yükü ve %5'lik payı gerçek donanımda ölçmek gerekir. Gerçek KV boyutunu
vLLM başlarken `GPU KV cache size: ... tokens` satırıyla verir.

## Tutma ve bırakma

Bir deployment, çalışması istendiği (`desiredState = running`) sürece GPU'larını **tutar**; gerçek durumu
ne olursa olsun.

| Durum | Üye GPU'lar |
|---|---|
| Çalışıyor (pulling, starting, healthy, unhealthy, failed, host offline) | Tutulur. Çöken ya da offline olan grup da GPU'ları tutar: Docker onu yeniden başlatıyor olabilir. |
| **Stop** | Başkasına verilebilir. Slice kayıtları kalır. |
| Stop sonrası tekrar başlatma | Üyeler yeniden kontrol edilir; biri başka modele verildiyse `gpu-group-member-busy` / `-claimed` ile reddedilir. |
| **Delete** veya force-remove | Tüm üyeler serbest kalır. |
| Üye GPU'da MIG açma | Tüm grup drain edilir. |
| Üye GPU agent raporundan 5 dakika kaybolur | Grup `failed` olur (`[gpu_missing]`), GPU'ları tutmaya devam eder. Başka GPU'lara **otomatik taşınmaz**. |
| Üye GPU MIG dilimlerine bölünür | Hemen `failed` (`[gpu_not_whole]`). |

Hatalı grubu silene (ya da offline host için force-remove edene) kadar GPU'lar tutulur.

::: warning Yükseltme
Console'un tüm replica'larını birlikte yükseltin: eski ve yeni sürüm bir arada çalışırken (rolling update) eski replica'lar GPU kilidi ve doluluk kontrolü yapmaz, bu yüzden iki model aynı GPU'ya yerleşebilir. İki deployment'ın aynı özel GPU'yu tuttuğunu görürseniz yeniden başlatma `gpu-group-member-claimed` ile reddedilir: birini silin.
:::

## NCCL: otomatik yeniden deneme

GPU'lar birbiriyle konuşamazsa agent hatayı `[nccl]` koduyla bildirir ve console **en fazla iki kez**
kendisi dener: önce `NCCL_P2P_DISABLE=1`, sonra `NCCL_CUMEM_HOST_ENABLE=0` (deployment env'ine yazılır,
timeline'da `device-center:nccl-retry` olarak görünür). Sınır deployment'ın ömrü boyunca iki denemedir.
Senin env'ine yazdığın değer hiçbir zaman ezilmez. İkisi de yetmezse hata kalır: sürücüyü ve GPU
bağlantılarını kontrol et.

Agent grup konteynerlerine ayrıca şunları koyar (sen env'e yazarsan seninki geçerli olur):
`CUDA_DEVICE_ORDER=PCI_BUS_ID`, `NCCL_DEBUG=WARN` (yalnız NCCL'in hata satırları loga düşer, hata
sınıflandırması bunlara dayanır) ve topoloji bir çift için peer-to-peer yok diyorsa `NCCL_P2P_DISABLE=1`.
Paylaşılan bellek özel bir tmpfs'tir (`--ipc=host` kullanılmaz).

## Hata kodları

Başarısız başlatma `lastError` alanında `[kod] cümle` olarak görünür; API deployment'ta ayrıca
`lastErrorCode` verir.

| Kod | Anlamı | Ne yapmalı |
|---|---|---|
| `tp_heads` | TP (TGI'da shard sayısı) modelin head sayısına bölünmüyor | Önerilen bölünmeyi seç, daha az GPU kullan; vLLM'de kalanları pipeline aşaması yap |
| `pp_unsupported` | Model pipeline paralelliği desteklemiyor | PP 1 (yalnız TP) kullan ya da başka model |
| `kv_context` | Bağlam KV cache'e sığmıyor | `--max-model-len` düşür, quantize et ya da GPU ekle |
| `oom` | Bir GPU'nun belleği bitti | `--gpu-memory-utilization` veya `--max-model-len` düşür, quantize et, daha çok GPU |
| `shm` | Paylaşılan bellek az | `shmSizeMiB` büyüt, tekrar deploy et |
| `nccl` | GPU'lar birbiriyle konuşamıyor | Console iki kez dener; olmazsa sürücü ve bağlantıları kontrol et |
| `gpu_lost` | Bir GPU düştü | Host'ta `nvidia-smi` ve kernel log'una bak, sonra yeniden başlat |
| `host_oom` | Host RAM'i bitti (kernel konteyneri öldürdü) | Host RAM'ini boşalt; büyük ağırlık yüklemek çok RAM ister |
| `exited` | Konteyner beklenmedik durdu | Timeline'daki log'a bak |
| `group_size`, `group_invalid` | Grup boyutu ya da üyeleri geçersiz | 2–8 GPU, TP × PP = GPU sayısı; deployment'ı silip yeniden yarat |
| `gpu_missing` | Üye GPU makinede yok | `nvidia-smi` listesini kontrol et, kalan GPU'larla yeniden yarat |
| `gpu_not_whole` | Üye GPU MIG dilimi | O GPU'larda MIG'i kapat, yeniden başlat |
| `group_unsupported` | Bu makine ya da runtime grup çalıştıramaz | NVIDIA makine ve vLLM/TGI/Ollama/custom kullan |
| `cdi_pinning` | Docker daemon yalnız `nvidia.com/gpu=all` sunuyor; 8 GPU'dan 4'ü sabitlenemez | GPU başına CDI aygıtı olan host kullan ya da gruba tüm GPU'ları ver |
| `args_mismatch` | Args grupla çelişiyor | `--tensor-parallel-size`, `--pipeline-parallel-size` (TGI'da `--num-shard`) bayrağını kaldır ya da eşitle |
| `pin_mismatch` | Konteyner grubunun GPU'larında değil çalışıyor | Deployment'ı yeniden başlat |

Oluşturma sırasında dönen `code` değerlerinin başlıcaları: `invalid-parallel-size` (bölünme modelin
head sayısına uymuyor; model okunabiliyorsa kontrol edilir), `size-mismatch`, `too-many-members`,
`duplicate-member`, `gpu-group-member-mig`, `gpu-group-mixed-gpus`, `gpu-group-flag-conflict`,
`gpu-group-runtime-unsupported` (hepsi `400`); `gpu-group-agent-too-old`, `gpu-group-host-unavailable`,
`gpu-group-member-busy`, `gpu-group-member-claimed`, `gpu-group-member-memory` (hepsi `409`).

## Sınırlar

- **Tek makine.** Birden çok makineye yayılma (Ray, çok-host) yok.
- **Yalnız tam GPU'lar**, MIG dilimi yok, en fazla **8**.
- Aynı GPU modeli (bellek ±%2, aynı compute capability ana sürümü).
- Data paralel ve expert paralel yok; grup modelin **tek kopyasıdır**.
- GPU kaybolursa başka GPU'lara otomatik taşıma yok; yeniden yerleştirme senin kararındır.
- Docker çöken konteyneri (`restart: unless-stopped`) yeniden başlatmaya devam edebilir ve her seferinde
  büyük ağırlıkları yükler. Hata kodunu görünce **Stop** ya da **Delete** et.
- Başarısızlık sınıflandırması konteyner log'una bakar; tanınmayan bir hata `exited` olarak kalır, ham log
  zaman çizelgesinde durur.

## Sonraki adım

→ [Sorun giderme](./troubleshooting#birden-cok-gpu): çok-GPU'ya özel belirtiler.
→ [Pools & Load Balancing](./pools): aynı modeli birkaç makineye koy, tek endpoint.
