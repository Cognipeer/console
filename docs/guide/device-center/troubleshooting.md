# Troubleshooting

## Host kaydı

### Host pending_claim'de görünmüyor

**Olası sebep**: Agent console'a ulaşamıyor.

Çözüm:

```bash
# Agent log'una bak
sudo journalctl -u cognipeer-gpu-agent -n 100

# console URL'ine network bağlantısı var mı?
curl -v https://console.example.com/api/health/live

# Env dosyası
sudo cat /etc/cognipeer-gpu-agent.env
```

Tipik hatalar:

- `EAI_AGAIN` / `getaddrinfo` — DNS sorunları.
- `ETIMEDOUT` — firewall outbound 443 kapalı.
- `Invalid fleet token` — token rotate edilmiş, install komutunu yenile.

### Pending_claim aynı host'tan tekrar tekrar geliyor

Reject ettiğin halde geri geliyor → agent hâlâ koşuyor. `sudo systemctl stop cognipeer-gpu-agent`
veya host'u önce claim edip sonra delete et.

### Toolchain badge'leri kırmızı

- **driver ✗** — `nvidia-smi` PATH'de değil veya driver yüklü değil. Image güncel mi?
- **cuda ✗** — `nvidia-smi` çıktısında `CUDA Version: X.Y` yok. Eski driver?
- **docker ✗** — `docker version` başarısız. `sudo systemctl status docker`.
- **nvidia-ctk ✗** — toolkit kurulu değil. Hâlâ çalışır ama container GPU göremez.

### Install komutu "Docker cannot be set up from inside this container" diyor

Makine bir VM değil, provider'ın verdiği bir container: içinde Docker daemon'ı, systemd ve
host'un `/var/run/docker.sock` socket'i yok. `get.docker.com` ya da `dockerd-rootless-setuptool.sh`
(root'ta çalışmaz) bu durumu çözmez. Tam VM veren bir tür, host socket'ini bağlayan bir şablon ya da
privileged container gerekir: bkz. [Provider container'ları](./provider-containers).

## Deployment

### Deployment `pulling` durumunda takılı kaldı

Büyük image (10GB+) zaman alır. 10 dakikadan uzunsa:

```bash
# Host'ta:
docker pull <image>
# manuel yaparak progress'i izle
```

Disk dolu? `df -h` ile kontrol et. Image cache `/var/lib/docker` altında.

### `unhealthy` flapping

Container kalkıyor, `/health` 200 verirken döngüye giriyor:

1. Container log: terminal modal → `deployment-exec` → `cat /tmp/...log`.
2. vLLM `--gpu-memory-utilization` çok yüksek → OOM → restart.
3. Disk model dosyalarını dolduruyor (HF cache) → `df -h /` kontrol et.

### `CUDA out of memory`

Model boyutu vs available VRAM:

- Library'deki `minVramGiB` değeri quantize edilmemiş referans. AWQ/GPTQ-INT4 ile 4× azalır.
- Model birkaç GPU'ya yayılıyorsa bkz. [Birden çok GPU](#birden-cok-gpu): bölünme (tensor × pipeline)
  grubun GPU sayısına eşit olmalı ve model o bölünmeyi desteklemeli. Host'taki **tüm** GPU'lar için
  `--tensor-parallel-size` yazmak yetmez; deployment'ın kendi GPU'ları vardır.
- MIG slice kullanıyorsan: o slice'a görünen VRAM = profile (3g.40gb = 40GB).

### Health probe 404

vLLM `/health` endpoint'i v0.5.x+'da `/health`, eski versiyonlarda `/v1/models`.
Custom deployment'larda `healthPath` field'ını doğru ayarla.

## Birden çok GPU

Model birkaç GPU'ya yayıldığında hata `lastError` alanında `[kod] cümle` olarak görünür. Kodların tam
listesi ve ne yapılacağı için bkz. [Multi-GPU modeller](./multi-gpu#hata-kodları).

### Deployment `starting`'de kalıyor veya sürekli yeniden başlıyor

1. Timeline'daki `lastError` koduna bak. Kod yoksa konteyner log'unu aç (`docker logs cognipeer-llm-<deploymentId>`).
2. Docker konteyneri sürekli yeniden başlatıyor olabilir; her seferinde ağırlıklar yeniden yüklenir.
   Nedeni bulana kadar deployment'ı **Stop** et.
3. Sık nedenler: head sayısına bölünmeyen tensor boyutu (`tp_heads`), küçük paylaşılan bellek (`shm`),
   GPU'ların birbirini görememesi (`nccl`), bir GPU'da yetmeyen bellek (`oom`).

### `[nccl]` hatası

GPU'lar birbirine bağlanamadı. Console en fazla iki kez kendisi dener (önce `NCCL_P2P_DISABLE=1`, sonra
`NCCL_CUMEM_HOST_ENABLE=0`). Hâlâ düşüyorsa:

- Host'ta `nvidia-smi topo -m` ve `nvidia-smi topo -p2p r` çıktısına bak: PCIe'de peer-to-peer yoksa
  NCCL veriyi `/dev/shm` üzerinden geçirir; `shmSizeMiB` yeterli mi?
- Sürücüyü güncelle. vLLM belgesi, NVLink'siz PCIe makinelerde görülen
  `peer access is not supported between these two devices` hatasını sürücü hatası sayar; çözüm sürücü
  güncellemesi ya da `NCCL_CUMEM_HOST_ENABLE=0`.
- Deployment env'ine `NCCL_DEBUG=TRACE` koyup yeniden başlat; log'da hangi aşamada düştüğü görünür.
  İş bitince kaldır: bu değişkenler yalnız geçici çözüm içindir ve hızı düşürebilir.

### `[shm]` hatası

Paylaşılan bellek (`/dev/shm`) yetmedi. Deployment'ı daha büyük `shmSizeMiB` ile yeniden yarat. Varsayılan
16 GiB'dır ve host RAM'inin yarısıyla sınırlıdır; Docker'ın kendi varsayılanı (64 MiB) çok-GPU için çok küçüktür.

### "GPU X belongs to the model ..." / `gpu-group-member-claimed`

O GPU çalışan **özel** bir grubun. Grubu durdur ya da başka GPU seç; ya da grubu `exclusive: false` ile
yeniden yarat.

### GPU kayboldu, grup `failed`

Üye GPU agent raporundan 5 dakika çıkarsa grup `[gpu_missing]` ile `failed` olur ve GPU'ları tutmaya
devam eder. `nvidia-smi` ile GPU'yu kontrol et; düzelttiysen deployment'ı yeniden başlat, düzelmediyse
sil ve kalan GPU'larla yeniden yarat.

## Pool

### `503 Pool has no healthy members`

Hiçbir üye `actualState=healthy` değil. Pool detail → member listesinde kim
unhealthy/failed işaretli? Onların log'una bak.

Çözüm: en azından bir üyenin healthy'e gelmesini bekle veya yeni deployment ekle.

### Pool round-robin'de cluster'da uniform değil

Multi-node console'da per-process cursor. Önemli ölçek için `least-busy`'ye geç
(DB-shared karar).

### Publish yaptım, Model Hub'da gözükmüyor

Provider/Model kayıtları `Providers` ve `Models` sekmelerinde çıkmalı. Yoksa:

```
GET /api/providers
GET /api/models
```

API'den gör. Hâlâ yoksa publish başarısız olmuş — pool detail'inde "Published" badge
var mı kontrol et, yoksa tekrar dene.

### Pool endpoint 401 dönüyor

- **Model Hub / Playground üzerinden:** pool detail'ine bak. **Re-authorization
  required** uyarısı varsa provider'ın token'ının sahibi silinmiş veya devre dışı
  bırakılmış ya da token iptal edilmiş demektir. **Re-authorize** butonuna bas:
  provider senin adına yeni bir token alır.
- **Kendi uygulamandan:** Bearer token yanlış. Pool publish edildiğinde mint edilen
  token sadece tek seferlik gösterildi. Kaybettiysen, pool'un publish edildiği projede
  kendine Model Hub yazma yetkili yeni bir tenant API token üret (`Settings → API Tokens`).
  `gpu-pool/<key>` etiketli token'ı iptal edersen Model Hub da onu kullandığı için pool'u
  re-authorize etmen gerekir.

### Pool endpoint 403 dönüyor

Pool yalnızca publish edildiği projenin token'ını ve kendi Model Hub provider token'ını
kabul eder. Cevaptaki `code` alanı nedenini söyler:

- `pool_project_mismatch` — token başka bir projeye ait (mesaj token'ın projesini söyler).
  Pool'un publish edildiği projenin token'ını kullan.
- `pool_not_published` — pool publish edilmemiş, hiçbir token kabul etmiyor. Önce
  **Publish to Model Hub** et.
- `pool_unpublishing` — pool unpublish ediliyor, bu sırada provider'ınki dahil hiçbir token
  kabul edilmez. Unpublish bitince gerekiyorsa yeniden publish et.

503 `pool_access_unverified` ise karar verilemedi demektir (model çağrılmadı); tekrar dene.
Ayrıntılar: [Yetkilendirme](/guide/authorization#gpu-pool-endpoints).

## MIG

### `apply-mig-profile` agent error

Tipik:

- `nvidia-smi: command not found` — host NVIDIA değil (UI bu host'a MIG göstermemeli).
- `Unable to enable MIG mode: Insufficient permissions` — agent root değil.
- `MIG mode setting requires a GPU reset` — process'ler GPU'yu tutuyor. Tekrar dene.

### Reconfigure sonrası deployment'ları bulamıyorum

MIG değiştiğinde eski slice UUID'leri kaybolur. Eski deployment'lar `stopped`'da
kalır. Yeni slice'lara yeni deployment yarat.

## Terminal

### "terminal access not enabled" hatası

Host kaydında `terminalEnabled = false`. Host detail'de claim formunda veya
sonradan toggle aç.

### Komut yazıyorum, çıktı gelmiyor

Phase 1 PTY-less. Bazı komutlar `stdin` line-buffered yerine raw bekleyebilir.
Workaround: `<command> < /dev/null` veya komutu agent log üzerinden çalıştır.

### WS bağlantısı kapanıyor

- TTL doldu (default 30dk).
- Agent restart oldu.
- Network blip — sekmeyi kapat, yeniden aç.

## Genel

### Agent token persisted dosyası bozuldu

```bash
sudo systemctl stop cognipeer-gpu-agent
sudo rm /var/lib/cognipeer-gpu-agent/agent-token
# install command'ı yeniden çalıştır (fleet veya registration token ile)
sudo systemctl start cognipeer-gpu-agent
```

### Console'dan host silindi, agent hâlâ ne yapar?

Silinen host **Kaldırılıyor** listesinde bekler. Agent çevrimiçi olduğunda modelleri kaldırır, onaylar
ve durur; host o zaman tamamen silinir. Hiç onaylamayan bir host 7 gün sonra otomatik kaldırılır;
makine bir daha gelmeyecekse **Zorla kaldır** ile hemen kaldırabilirsin (makinede çalışan ne varsa
orada kalır). Makineyi geri eklemek için install komutunu yeniden çalıştır.

### Bundle eski, agent'ı upgrade et

```bash
sudo curl -fsSL <new-asset-url> -o /tmp/agent.tar.gz
sudo tar -xzf /tmp/agent.tar.gz -C /opt/cognipeer-gpu-agent
sudo systemctl restart cognipeer-gpu-agent
```

Mevcut agent token korunur (state dir dokunulmaz).

## Hâlâ takıldıysan

1. `journalctl -u cognipeer-gpu-agent --since "10 minutes ago"` çıktısını topla.
2. `Audit Log` sayfasında ilgili `device-center.*` event'lerini filtrele.
3. Pool sorunuysa: `Inference Monitoring` sayfasında üyelerin metric'i geliyor mu?

→ [FAQ](./faq) — sıkça sorulan sorular.
