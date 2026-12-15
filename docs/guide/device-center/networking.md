# Ağ ve bağlantı modları

Console'un bir host'taki modellere nasıl ulaştığını host detayındaki **Connection** kartı
belirler. Agent'ın console'a bağlanması (heartbeat, komutlar) her modda aynıdır: agent
console'a dışarı doğru HTTPS ile bağlanır. Değişen, console'dan modele giden trafiktir.

| Mod | Console nereye bağlanır | Host'ta açık olması gereken | Ne zaman |
|---|---|---|---|
| **Direct** | `http://<service address>:<model portu>` | Her modelin portu | Console ile host aynı ağda (VNet, VPN) |
| **Agent gateway** | Endpoint URL, yoksa `http://<service address>:<gateway portu>` | Yalnız gateway portu (varsayılan `7480`) ya da bir tünel | Tünel / HTTPS VPN / reverse proxy arkasındaki host'lar |
| **Relay (outbound)** | Agent'ın console'a açtığı bağlantı | Hiçbir şey | NAT arkası, gelen bağlantı alamayan makineler (ör. dizüstü Mac) |

## Direct

Varsayılan mod. Console her modelin portuna **service address** üzerinden bağlanır. Service
address bir IP ya da DNS adıdır (`10.0.0.4`, `host.tailnet.ts.net`); URL değildir.

Mac'te MLX modelleri yalnız `127.0.0.1`'de dinler; direct modda bunlara gateway portu
üzerinden (aynı service address) ulaşılır.

## Agent gateway

Agent tek bir portta (varsayılan `7480`) tüm modellerin önünde durur. Console her isteğe
yalnız o deployment için geçerli bir token ekler; gateway token'ı doğrular ve isteği
makinedeki modele iletir. Bu modda Docker modelleri de yalnız `127.0.0.1`'de dinler.

Önüne bir tünel ya da HTTPS adı koyup **Endpoint URL** alanına yazabilirsiniz:

```bash
# ngrok
ngrok http 7480
# → Endpoint URL: https://<adınız>.ngrok.app

# Cloudflare Tunnel
cloudflared tunnel --url http://localhost:7480

# Tailscale Funnel
tailscale funnel 7480
```

Endpoint URL `http://` ya da `https://` ile başlamalı; kullanıcı adı/parola, query ve
fragment içeremez. Bir yol öneki (`https://proxy.example.com/gpu-01`) kabul edilir.
Console, endpoint URL'e yalnız genel (public) adresler üzerinden bağlanır.

Tünel yalnız aynı makineden geliyorsa gateway'i dışarı açmak gerekmez:
`COGNIPEER_GATEWAY_BIND=127.0.0.1`.

## Relay

Agent console'a dışarı doğru kalıcı bir WebSocket açar; model istekleri bu bağlantı
üzerinden taşınır. Port, tünel, genel IP gerekmez. Console birden fazla node'da çalışıyorsa
istekler node'lar arasında Redis üzerinden yönlendirilir.

Relay, akışlı (streaming) yanıtları da taşır. Tek istek gövdesi en fazla 32 MB olabilir.

## Bağlantıyı test etme

Kartta **Test connection** şunları dener:

- relay modunda agent'ın bağlı olup olmadığını,
- gateway modunda gateway'in yanıt verip vermediğini,
- host'taki (en fazla 5) deployment için `GET /v1/models` çağrısını.

Her adım hata nedeniyle birlikte listelenir (bağlantı reddedildi, ad çözülemedi, zaman aşımı…).

## Mod değiştirirken

- Değişiklikten sonra inference izleme kayıtları yeni adrese güncellenir. Relay modunda
  bu kayıtlar kaldırılır (izleme relay üzerinden yapılmaz); Model Hub ve pool trafiği relay
  üzerinden çalışmaya devam eder.
- Gateway ya da relay modundayken başlatılan Docker modelleri `127.0.0.1`'de dinler.
  **Direct**'e döndüğünüzde bu modelleri yeniden başlatın ki portları dışarıdan erişilebilir
  olsun.
