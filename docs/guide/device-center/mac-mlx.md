# Mac (Apple Silicon) ve MLX

macOS'ta Docker container'ları bir Linux sanal makinesinde çalışır ve **Apple GPU'ya
erişemez**: container içindeki model CPU'da, MLX'e göre birkaç kat yavaş çalışır. GPU'yu
kullanmak için modeli **MLX** runtime'ı ile deploy edin. Agent MLX modellerini Docker
olmadan, doğrudan Mac üzerinde (`mlx_lm.server`, launchd işi olarak) çalıştırır.

## Önkoşullar

| Bileşen | Gerekli mi? | Not |
|---|---|---|
| Apple Silicon (M1–M4) | **Evet** | Intel Mac'te MLX yok. |
| Python 3.11+ ya da `uv` | MLX için **evet** | `brew install uv` yeterli. Kurulum `--auto-install-prereqs` ile `uv`'yi kendisi kurar. |
| Docker Desktop | Hayır | Yalnız Docker runtime'ları (Ollama, özel image'lar) için; bunlar CPU'da çalışır. |

Agent ilk MLX deployment'ında bir Python sanal ortamı oluşturup `mlx-lm`'i kurar
(bir kez). Host detayındaki deploy penceresi MLX'in hazır olup olmadığını ve eksik olanı
gösterir.

## Model seçimi

Deploy penceresinde Apple Silicon host'lar için:

- **MLX · Apple GPU (recommended)** — GPU'da çalışır. Katalogda hazır MLX modelleri var;
  Hugging Face aramasında `mlx-community/…` dönüşümleri de çıkar
  (ör. `mlx-community/Qwen3-8B-4bit`).
- **… · CPU (Docker)** — Docker runtime'ları. Uyarıyla birlikte gösterilir.

4-bit dönüşümler belleğe en rahat sığanlardır: 8B ≈ 5–6 GB, 30B-A3B ≈ 18 GB, 70B ≈ 40 GB.

### Embedding modelleri

`mlx_lm.server` yalnızca sohbet sunar. "What it serves" **Embedding** olan bir MLX modeli için agent,
`mlx-embeddings` paketiyle kendi embedding sunucusunu çalıştırır: OpenAI uyumlu `POST /v1/embeddings`
(`input` metin ya da metin listesi, `encoding_format` `float` ya da `base64`). Katalogda hazır olanlar:
Qwen3 Embedding 0.6B (MLX, 4-bit) ve BGE-M3 (MLX, 8-bit), ikisi de 1024 boyutlu.

- Pooling modelin kendi sınıfınınki (Qwen3: son token); adında `bge` geçen modellerde CLS. Gerekirse
  sunucu argümanı `--pooling cls|model` ile değiştirilir.
- `dimensions` yalnızca modelin kendi boyutuyla kabul edilir.
- Uzunluk: modelin kendi sınırı (Qwen3 Embedding 32.768, BGE-M3 8.192 token; `--max-length` ile değiştirilir). Sınırı
  aşan girdi kırpılmaz, `400` ile reddedilir. Uzun girdiler tek tek, kısa parçalar topluca işlenir.
- BGE-M3 uzun girdide çok bellek ister: 8.192 token'lık tek bir girdi 10 GB'ın üzerine çıkar, 16 GB'lık bir Mac'te
  takasa düşer. Kısa parçalar (RAG chunk'ları) az bellekle çalışır.
- Eski bir agent bu sunucuyu çalıştıramaz; konsol böyle bir deploy'u "agent'ı güncelleyin" diye reddeder.
  Agent'ı güncelledikten sonra, daha önce `mlx-lm` ile kurulmuş embedding deployment'larını silip yeniden kurun.

## Bellek

Mac'te RAM ve GPU belleği ortaktır, ama GPU hepsini kullanamaz. Agent şunları ayrı ayrı
raporlar:

- **GPU payı** — Metal'in GPU'ya ayırabildiği bellek (`iogpu.wired_limit_mb` ayarı, yoksa
  MLX'in bildirdiği değer, yoksa RAM'in yaklaşık 2/3–3/4'ü). Slice bu değeri gösterir ve MLX
  modellerinin sığıp sığmadığı buna göre hesaplanır.
- **Docker VM belleği** — Docker Desktop'ın sanal makinesine verilen bellek. Docker
  runtime'larının sığma hesabı buna göre yapılır.

## Model dosyaları

İndirilen ağırlıklar `COGNIPEER_MODEL_CACHE_DIR` altında (varsayılan
`<state dir>/models`) tutulur. Yeniden başlatma modeli yeniden indirmez; deployment
silinince, başka bir deployment kullanmıyorsa, dosyalar da silinir. İlk indirme ilerlemesi
deployment zaman çizelgesinde görünür.

## Ağ

MLX modelleri yalnız `127.0.0.1`'de dinler. Console bunlara agent gateway ya da relay
üzerinden ulaşır; dizüstü bir Mac için en kolayı **Relay** modudur. Ayrıntılar:
[Ağ ve bağlantı modları](./networking).

## Agent servisi

Mac'te agent bir launchd servisi olarak kurulur:

```bash
launchctl print gui/$(id -u)/com.cognipeer.gpu-agent      # durum
launchctl kickstart -k gui/$(id -u)/com.cognipeer.gpu-agent  # yeniden başlat
```

Kurulum, ev dizininde `"type": "module"` içeren bir `package.json` olsa bile çalışır.
