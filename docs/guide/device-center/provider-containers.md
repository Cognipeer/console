# Provider container'ları (Docker yok)

GPU bulutlarının bazı kiralama türleri sana bir **VM** değil, çalışan bir **container**
verir (web terminali ya da SSH ile içine girersin). Agent modelleri Docker ile çalıştırır;
container'ın içinde ise çoğu zaman bir Docker daemon yoktur ve kurulamaz. Install komutu
daemon çalıştıramayacak bir container'da Docker'ı kurmaz ve nedenini söyleyip durur.
**Privileged** bir container daemon çalıştırabilir: orada Docker kurulur (aşağıda 3. seçenek).

## Belirtiler

- Prompt'un `root@<container-id>:/workspace#` gibidir; `systemctl` çalışmaz ya da
  `System has not been booted with systemd` der.
- `docker info` ya da `docker ps`: `Cannot connect to the Docker daemon` ve
  `/var/run/docker.sock` yok.
- Install komutu şunu basar ve `exit 4` ile biter:

  ```
  Docker cannot be set up from inside this container.
    This is a container with no Docker daemon, no systemd and no host socket
  ```

Install script'i bu durumu kendisi anlar: `/.dockerenv` ya da container cgroup'u var, daemon
socket'i yok, systemd PID 1 değil ve container privileged değil (`CAP_SYS_ADMIN` yetkisi
yok). `--auto-install-prereqs` bu makinede Docker paketlerini
**kurmaz**: paketler kurulur ama daemon hiç başlamaz, ve `get.docker.com` çıktısı
(`unable to enable the docker service`, `dockerd-rootless-setuptool.sh install`) seni
çözümsüz bir yola sokar. Node gibi diğer önkoşullar yine otomatik kurulur.

## Rootless Docker çözüm değil

`dockerd-rootless-setuptool.sh install` **root olarak çalışmaz**
(`Refusing to install rootless Docker as the root user`). Provider container'ında genellikle
root'sundur. Root olmayan bir kullanıcıyla da rootless daemon kullanıcı namespace'i ve ek
yetkiler ister; kısıtlı container'larda bunlar çoğunlukla yoktur. Bu yüzden bu yolu deneme.

## Ne işe yarar

1. **Tam VM veren bir tür ya da şablon seç.** VM'de systemd çalışır ve Docker normal
   şekilde kurulur; install komutu olduğu gibi çalışır. Örnek: Vast.ai'nin dokümanına göre
   standart (container) instance'larda Docker-in-Docker desteklenmez; init manager
   (systemd) ve Docker'ın kurulabildiği yer **VM instance**'larıdır
   ([Virtual Machines](https://docs.vast.ai/guides/instances/virtual-machines),
   [Instances FAQ](https://docs.vast.ai/documentation/reference/faq/instances)). Başka
   provider'larda aynı ayrım farklı adlarla geçer; provider'ın güncel dokümanına bak.
   VM türünde GPU ve NVIDIA driver'ının sunulup sunulmadığı da provider'a göre değişir:
   kiralamadan önce kontrol et.
2. **Host'un Docker socket'ini container'a bağlayan bir şablon kullan.** Container'da
   `/var/run/docker.sock` varsa agent host'un daemon'ını kullanır (`docker ps` çalışır) ve
   install komutu uyarı vermeden geçer. Socket başka bir yoldaysa install komutunu
   `DOCKER_HOST=unix:///yol/docker.sock` tanımlıyken root olarak çalıştır: script de agent da o
   socket'i kullanır (`sudo` bu değişkeni siler). Bunu yalnızca provider ya da şablon sağlar; çalışan
   bir container'a sonradan eklenmez. Socket'e erişen herkes host'ta root yetkisine sahiptir
   ([`docker-debug` terminali](./terminal) için de aynısı geçerli).
3. **Privileged container (Docker-in-Docker).** Container `--privileged` ile (ya da
   `--cap-add=SYS_ADMIN` gibi eşdeğer yetkiyle) başlatılabiliyorsa install komutu Docker'ı
   orada kurar (`--auto-install-prereqs`; elle kurmak istersen
   [Docker Engine kurulumu](https://docs.docker.com/engine/install/)). Script, container'ı
   `CAP_SYS_ADMIN` yetkisi varsa privileged sayar. Systemd olmadığı için daemon'ı elle
   başlatırsın:

   ```bash
   dockerd > /var/log/dockerd.log 2>&1 &
   docker info          # daemon cevap veriyor mu?
   ```

   Sonra install komutunu aynen yeniden çalıştır. Tek başına `CAP_SYS_ADMIN` bazı
   provider'larda daemon için yetmeyebilir (seccomp/AppArmor); `--privileged` en
   güvenlisidir. Container yeniden başlayınca ne daemon ne
   agent kendiliğinden kalkar (systemd yoktur; agent `nohup` ile çalışır): ikisini elle
   başlat (`dockerd &`, sonra `/opt/cognipeer-gpu-agent/start.sh`) ya da provider'ın başlangıç
   komutuna ekle. Çoğu provider container'ı privileged değildir; o zaman 1. ya da 2. seçenek
   kalır.

## Install komutunu yeniden çalıştırmak

Docker hazır olduktan (daemon cevap veriyor) install komutunu aynı fleet token ile tekrar
çalıştır. Script idempotent'tir; bkz. [Host Onboarding](./onboarding).

Container'da zaten bir `docker` CLI'ı varsa ama daemon'a
ulaşılamıyorsa install komutu durmaz, uyarı verip devam eder: agent kurulur ama Docker'a
ulaşamadığı için model deploy edemez. Systemd olmayan bir container'da uyarı sana daemon'ı
`dockerd &` ile başlatmanı söyler. Docker'ı düzelttikten sonra install komutunu yeniden
çalıştır.

→ [Troubleshooting](./troubleshooting) — başka kurulum ve deployment sorunları.
