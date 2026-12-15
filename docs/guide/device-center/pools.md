# Pools & Load Balancing

Pool, **aynı modeli serve eden** N deployment'ı tek bir OpenAI-compatible endpoint
arkasına koyar. Tipik kullanım:

> "Qwen 2.5 72B'yi 6 makinede ayağa kaldıracağım, uygulamalarım sadece tek endpoint görsün."

## Pool yaratmanın iki yolu

### A. Bulk deploy (önerilen — yeni model + yeni pool)

`Pools → Bulk deploy model`:

1. **Model** seç (library'den).
2. **Hostlar** — sadece online ve uyumlu olanlar listelenir. Checkbox + slice picker.
3. **Pool name** + algoritma → **Deploy**.

Tek atomik çağrı: N deployment yaratılır, hepsi pool'a otomatik üye olur. Mid-flight
failure'da otomatik **rollback** (kısmen yaratılmış deployment'lar geri alınır).

#### Aynı makinede birden çok kopya

**Run a model → Birkaç kopya, tek endpoint**'te her makine için kopya sayısı seçilir. Her
kopya ayrı bir deployment'tır (ayrı process, ayrı port); pool hepsini tek endpoint
arkasında dengeler. Bellek kontrolü kopya sayısı × kopya başı ihtiyacı ve makinede zaten
çalışan modelleri birlikte sayar. Mac'te (MLX) console, GPU çalışma belleğine
(`iogpu.wired_limit_mb`, yoksa macOS'un varsayılan payı) sığmayan kopyayı reddeder;
toplu deploy'da bir kopya sığmazsa hepsi geri alınır.

`mlx_lm.server` istekleri kendi içinde batch'ler (continuous batching; varsayılan
`--decode-concurrency 32`, `--prompt-concurrency 8`, deployment args'ından değiştirilebilir).
`--kv-bits`, `--draft-model`, `seed` içeren ve görsel içeren istekler tek tek işlenir.
Token üretimi bellek bant genişliğiyle sınırlı olduğundan aynı Mac'te birden çok kopya
toplam token/sn'yi artırmaz, belleği kopya sayısı kadar harcar: verim için tek kopya
yeterli, birden çok kopya yalıtım ya da yedeklilik içindir.

### B. Mevcut deployment'ları gruplama

Önceden deploy ettiğin aynı-modelli deployment'lar varsa:

1. `Pools` sayfasında **Bulk deploy** yerine `POST /api/device-center/pools` ile boş bir pool yarat.
2. Pool detail → **Add member** → aynı `modelName` ile uyumlu deployment'lar candidate
   olarak listelenir.

## Load-balancing algoritmaları

| Algoritma | Davranış | Ne zaman kullan? |
|---|---|---|
| **Round-robin** | Sırayla her üyeye bir istek. | Default. Eşit donanım, kabaca eşit yük. |
| **Least-busy** | `vllm:num_requests_running` en düşük olanı seç. | Uzun kuyruk derinliği değişen workload (chat). |
| **Weighted-static** | Üye başına ağırlık. | Heterojen donanım (A100 80GB + A100 40GB karışık). |
| **Random** | Rastgele. | Sadece debug/test. |

Algoritma pool detail'inde Select'ten anlık değişir. **In-flight istek etkilenmez**;
yeni istekler yeni algoritmayla seçilir.

### Least-busy nasıl çalışır?

1. Pool üyelerinin her birinin `inferenceServerKey`'inden son metrics snapshot çekilir
   (`numRequestsRunning`).
2. Bütün üyelerde metrics varsa en küçük değer kazanır.
3. Bir üyede bile metrics yoksa (MLX üyeleri — `mlx_lm.server`'ın `/metrics`'i yok —
   ya da poller'ın henüz okumadığı yeni bir deployment) bütün üyeler aynı ölçüyle
   karşılaştırılır: bu console process'inin o üyeye gönderip yanıtı henüz bitmemiş
   istek sayısı. Sayaç yanıt bittiğinde, hata verdiğinde ya da istemci bağlantıyı
   kapattığında düşer.
4. Birden fazla üye aynı değerdeyse round-robin (tie-break).

Seçim ve sayacın artması tek adımdır: aynı anda gelen istekler birbirinin
rezervasyonunu görür, bir patlama tek bir boş üyeye yığılmaz, üyelere dağılır.

Metrics `inferenceMonitoring` poller'ından beslenir (varsayılan 60 sn poll). Daha hızlı
reaksiyon için poll interval'i azaltabilirsin.

### Ulaşılamayan üye: bir kez başka üyeye

İstek **yalnızca model server'a kesinlikle ulaşmadıysa** ve **bir kez** başka bir
sağlıklı üyeye gider:

- üyeye yol yok;
- bağlantı hiç açılmadı (`ECONNREFUSED`, DNS, bağlantı zaman aşımı; birden çok adres
  varsa hepsi reddetti);
- relay: console agent'a hiçbir şey göndermedi (agent relay'e bağlı değil);
- agent, isteği model server'a **iletmediğini tipli olarak** bildirdi: gateway yanıtında
  `x-cognipeer-not-forwarded` başlığı, relay'de hata çerçevesinin `notForwarded`
  alanı (`model-not-listening`, `deployment-not-running`, `agent-busy`). Bu başlığı
  yalnızca agent koyar; model server'ın yanıtındaki aynı başlık silinir.

Başka her durumda **tekrar denenmez**: zaman aşımı, kopan bağlantı, relay publish
hatası (mesaj agent'a ulaşmış olabilir), sebepsiz agent hatası, üyeden gelen herhangi
bir yanıt (hangi status olursa olsun). Model isteği işlemeye başlamış olabilir ve chat
completion idempotent değildir. Bu sinyali göndermeyen eski agent sürümlerinde
tekrar deneme yoktur; tekrar deneme için agent'ı güncelle.

### Weighted-static örneği

İki A100 80GB + dört A100 40GB:

```
weights: {
  "deployment-a100-80-1": 4,
  "deployment-a100-80-2": 4,
  "deployment-a100-40-1": 1,
  "deployment-a100-40-2": 1,
  "deployment-a100-40-3": 1,
  "deployment-a100-40-4": 1,
}
```

İstekler ~%67 büyük makinelere, ~%33 küçük makinelere düşer.

Pool detail'inde algoritma `weighted-static` olduğunda her üye satırında bir
NumberInput çıkar → değiştir → kaydetmen gerekmez (anında patch'lenir).

## Endpoint

Pool, Model Hub'a publish edildiği projenin token'larıyla çağrılır:

```
POST https://console.example.com/api/internal/gpu-pool/<poolKey>/v1/chat/completions
Authorization: Bearer <pool'un publish edildiği projenin API token'ı>
content-type: application/json

{ "model": "Qwen/Qwen2.5-72B-Instruct", "messages": [...] }
```

Streaming, embeddings, listing — vLLM'in OpenAI uyumlu sub-path'leri olduğu gibi geçer.

Bu endpoint **Bearer token** ister ve yalnızca iki token'ı kabul eder: pool'un Model Hub'da
publish edildiği projenin token'ını ve pool'un kendi Model Hub provider token'ını. Publish
edilmemiş pool hiçbir token kabul etmez. Önce pool'u **Publish to Model Hub** et (sonraki
bölüm). Sonra o projeye bağlı bir tenant API token üret (`Settings → API Tokens`) ya da
publish'te gösterilen token'ı kullan. Başka bir projenin token'ı 403 alır; hata kodları
[Yetkilendirme](/guide/authorization#gpu-pool-endpoints) sayfasında.

## Model Hub'a publish

Pool detail → **Publish to Model Hub**:

1. Modality seç (LLM / Embedding / STT / TTS / OCR / Moderation).
2. **Publish** → console iki şey yapar:
   - **Senin adına** yeni bir **API token** mint eder. Token yalnızca Model Hub
     yazma yetkisiyle sınırlıdır (`models: write`) ve provider'ın projesine bağlıdır.
     Bu yüzden publish için Model Hub'da yazma yetkin olmalı.
   - **IProvider** (`openai-compatible`, `baseUrl = pool URL`, `apiKey = mint edilen token`)
     ve **IModel** (`modelId = pool's modelName`) kayıtları açar.
3. UI sana mint edilen token'ı **bir kez** gösterir. Provider'da encrypted saklanır.

Healthy olan bir deployment otomatik publish edildiğinde token, **deployment'ı
başlatan kullanıcı** adına (`gpu-pool/<key> (auto)` etiketiyle) aynı kapsamla mint edilir.

Bu noktadan sonra normal **Model Hub** akışı içinde pool, sıradan bir provider
gibi davranır. Agent'lar `models/v1/chat/completions` çağrısı yaparken pool'a
yönlenir.

::: tip Token sahibi devre dışı kalırsa
Token, sahibinin yetkileriyle çalışır. Sahibi silinir veya devre dışı bırakılırsa
token da çalışmaz; pool listesinde **re-authorize** rozeti, pool detail'inde
**Re-authorization required** uyarısı çıkar. **Re-authorize** butonu provider'a
senin adına yeni bir token verir (eskisi iptal edilir); Model Hub çağrıları hemen düzelir.
:::

## Member yönetimi

- **Add member** — aynı modelName'i serve eden ve henüz pool'a dahil olmayan
  deployment'ları listeler. Multi-pool desteği var: bir deployment birden çok
  pool'a üye olabilir.
- **Remove member** — pool'dan çıkarır, container çalışmaya devam eder. Tekrar eklemek
  istersen add-member modalına geri döner.
- **Delete pool** — sadece pool kaydını siler. Member deployment'lar çalışmaya
  devam eder. Onlar da gitsin istersen önce **Stop** + **Delete** at her bir
  deployment'a (gelecekte: "delete with members" toggle).

## Sağlıklı vs unhealthy üye davranışı

- Pool **sadece healthy** üyelere request gönderir.
- Unhealthy/draining üyeler atlanır.
- Hiç healthy üye yoksa → `503 Pool has no healthy members`.
- Üye sayısı yetersizleştiğinde alert kuralı kurabilirsin (bkz. Alerts entegrasyonu).

## Pool ↔ Cluster davranışı

Pool proxy `console` process'inin içinde çalışır. Multi-node cluster'da:

- Her node DB'den aynı pool listesini görür → her node proxy yapabilir.
- Round-robin cursor'ı **per-process** in-memory. 6 üyeli pool'da 3 node varsa her
  node'da cursor ayrı; load distribütion makro düzeyde uniform kalır.
- Bu, küçük pool'larda hafif unfairness yaratabilir. Önemli ölçek için
  `least-busy` algoritmasına geç — metrics'i olan üyelerde **DB-backed** karar verir,
  node-shared olur. Metrics'i olmayan üyelerde (MLX) least-busy'nin saydığı açık
  istekler de **per-process**'tir: her node kendi gönderdiklerini dengeler.

## Best practice'ler

- **6+ üye** kullan least-busy ile → fluktuasyona dayanıklı.
- vLLM'i `--max-num-seqs` ile sınırla → her üye predictable queue depth verir.
- **Publish** etmeden önce 1-2 deployment'ı healthy olmasını bekle → boş pool publish edersen
  sonradan üye eklemek zorundasın.
- Pool için ayrı bir tenant API token tut → audit log temiz olur (`gpu-pool/<key>` etiketi).

## Sonraki adım

→ [MIG Reconfigure](./mig) — A100/H100'de fiziksel GPU'yu parçala.
