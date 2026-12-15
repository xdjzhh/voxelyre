# Ubuntu 26.04 服务器离线环境与 NVIDIA 驱动安装手册

适用范围：**Ubuntu 26.04（x86_64）服务器，带 NVIDIA 显卡，不能连外网**。
目标：用一套离线包，把「编译工具 + Docker + Docker Compose + NVIDIA Container Toolkit + NVIDIA 驱动」装到新服务器上，并把这些包整理成可反复使用的套件。

> 本手册只涉及环境和驱动，**不包含** nginx、LanguageResources 两个服务及其镜像。

已验证环境：10.80.182.55，Ubuntu 26.04.1 LTS，内核 7.0.0-30-generic，RTX 3060 12GB，Secure Boot 关闭。安装后重启两次复验通过。

---

## 1. 套件内容

目录名 `bundle-26.04/`，打包文件 `offline-bundle-26.04.tar`（约 706 MB）。

| 文件/目录 | 说明 |
|---|---|
| `install.sh` | 一键安装脚本（root 执行），支持 `--check` / `--driver` |
| `pkgs/` | 84 个 deb，共 181 MB：build-essential（gcc/g++/make）、docker-ce、containerd、compose/buildx 插件、nvidia-container-toolkit 以及它们的全部依赖 |
| `NVIDIA-Linux-x86_64-620.73.04.run` | NVIDIA 驱动（约 524 MB），内核模块在本机编译 |
| `SHA256SUMS` | 所有文件的 SHA256 校验值，`install.sh` 开头会自动校验 |
| `fetch-2604.sh` | 在联网机器上重新生成 `pkgs/` 的脚本（见第 7 节） |

存放位置：

- 本地：`C:\Users\zzz\voxelyre-offline\bundle-26.04\`，打包文件 `C:\Users\zzz\voxelyre-offline\offline-bundle-26.04.tar`
- 服务器 10.80.182.55：`/home/zzz1/offline/bundle-26.04/`，打包文件 `/home/zzz1/offline/offline-bundle-26.04.tar`

---

## 2. 安装前提

在目标服务器上确认以下条件，不满足的先处理：

| 检查项 | 命令 | 要求 |
|---|---|---|
| 系统版本 | `lsb_release -ds` | `Ubuntu 26.04.x LTS`（其它版本脚本会警告，不建议继续） |
| 内核头文件 | `dpkg -s linux-headers-$(uname -r)` | 必须已安装，否则驱动无法编译 |
| Secure Boot | `mokutil --sb-state` | 必须是 `disabled`，开启时请进 BIOS 关闭 |
| 权限 | `sudo -v` | 需要 root/sudo 权限 |

---

## 3. 安装步骤

### 3.1 拷贝到服务器并解压

在本地（Windows）执行，把 tar 传到服务器：

```powershell
scp C:\Users\zzz\voxelyre-offline\offline-bundle-26.04.tar 用户名@服务器IP:~/
```

登录服务器，解压并校验：

```bash
cd ~
tar -xf offline-bundle-26.04.tar
cd bundle-26.04
sha256sum -c SHA256SUMS --quiet && echo "校验通过"
```

### 3.2 模拟安装（不改系统）

```bash
sudo ./install.sh --check
```

正常输出示例（数量随服务器已有软件不同而变化）：

```
=== 1/5 校验文件 ===
=== 2/5 生成本地软件源索引 ===
=== 3/5 模拟安装 ===
将安装 47 个包：
  build-essential 12.12ubuntu2.26.04.2
  docker-ce 5:29.10.2-1~ubuntu.26.04~resolute
  ...
=== 模拟结束，未改动系统 ===
```

如果出现 `Remv`、`E:`、`W:` 行并提示“模拟安装发现卸载/错误，已中止”，**不要继续安装**，按第 6 节排查。

### 3.3 第一次执行：安装软件包 + 屏蔽 nouveau

```bash
sudo ./install.sh --driver
```

这次会完成：校验 → 建本地源 → 模拟 → 安装 47 个包 → 启动 Docker → 注册 nvidia 运行时 → 把当前用户加入 docker 组 → 写入 nouveau 屏蔽配置 → 重建 initramfs。
最后会提示：

```
nouveau 仍在运行，已写入屏蔽配置并重建 initramfs。请重启后再次执行：sudo ./install.sh --driver
```

这是**预期行为**（脚本以退出码 3 结束），不是失败。

### 3.4 重启

```bash
sudo reboot
```

### 3.5 第二次执行：安装驱动

重新登录后再次执行：

```bash
cd ~/bundle-26.04
sudo ./install.sh --driver
```

这次软件包部分显示“将安装 0 个包”（已装好会自动跳过），然后编译并安装 NVIDIA 驱动，最后打印 `nvidia-smi`：

```
=== 5/5 安装 NVIDIA 驱动 ===
...
NVIDIA GeForce RTX 3060     12GB   ...
=== 全部完成，建议重启一次确认驱动随系统自动加载 ===
```

### 3.6 再次重启并复验

```bash
sudo reboot
```

重新登录后执行第 4 节的验证命令。

---

## 4. 验证

```bash
# 驱动
nvidia-smi
cat /proc/driver/nvidia/version
grep -c '^nvidia' /proc/modules          # 应大于 0
grep '^nouveau' /proc/modules || echo "nouveau 未加载"

# Docker 与 nvidia 运行时
docker --version
docker compose version
docker info | grep -iA3 'Runtimes'       # 应包含 nvidia
systemctl is-active docker

# GPU 容器（需要任意一个 glibc 基础镜像，alpine 这类 musl 镜像不行）
docker run --rm --gpus all --entrypoint nvidia-smi <镜像名> -L
```

正常结果：`nvidia-smi` 显示显卡型号和驱动版本 620.73.04；GPU 容器命令输出 `GPU 0: NVIDIA GeForce RTX 3060 ...`。

注意：`docker` 命令需要当前用户在 docker 组里，加入组后要**重新登录**才生效，或者临时用 `sudo docker`。

---

## 5. 安装了什么（版本）

| 组件 | 版本 |
|---|---|
| gcc / g++ | 15.2.0（与 26.04 内核编译器一致） |
| make | 4.4.1 |
| binutils | 2.46 |
| build-essential | 12.12ubuntu2.26.04.2 |
| Docker（docker-ce） | 29.10.2 |
| containerd.io / runc | 2.4.3 / 1.5.3 |
| Docker Compose 插件 | v5.8.1 |
| docker buildx 插件 | 0.39.1 |
| NVIDIA Container Toolkit | 1.20.2 |
| NVIDIA 驱动 | 620.73.04 |

以 10.80.182.55 为例，实际动作是 **新装 42 个包 + 升级 5 个依赖包**（gcc-16-base、libbz2-1.0、libstdc++6、libatomic1、libgcc-s1 的安全更新版本），共 47 个。

说明：

- 脚本只安装上面这些组件及其依赖，**不会**执行 `apt upgrade` 做全系统更新。全系统更新需要另外准备镜像源。
- 驱动没有使用 dkms。以后服务器升级内核后，需要重新执行一次 `sudo ./install.sh --driver`（并先装好新内核的 `linux-headers-`）。
- 脚本可以重复执行，已安装的部分会跳过；`--check` 显示 0 个包即表示环境已就绪。

---

## 6. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 提示 `nouveau 仍在运行…请重启后再次执行` | 正常流程，`sudo reboot` 后再执行一次 `sudo ./install.sh --driver` |
| `缺少 linux-headers-x.x.x，无法编译驱动` | 先安装当前内核的头文件包（`linux-headers-$(uname -r)`，可从 Ubuntu 26.04 ISO 的 pool 目录取），再重新执行 |
| `警告：Secure Boot 已开启` | 进 BIOS 关闭 Secure Boot 后重启，再执行 `--driver` |
| `sha256sum` 校验失败 | 传输过程中文件损坏，重新拷贝 tar |
| `--check` 报 `Depends: xxx but it is not going to be installed` | 目标服务器缺少套件之外的依赖（和 10.80.182.55 的软件状态不同），按第 7 节用该服务器的 `/var/lib/dpkg/status` 重新生成套件 |
| `docker: permission denied` | 当前用户不在 docker 组，或加组后没有重新登录。执行 `sudo usermod -aG docker $USER` 后重新登录 |
| `nvidia-smi` 报 `Couldn't communicate with the NVIDIA driver` | 驱动刚装完模块还没加载好，重启一次；重启后仍报错，查看 `/var/log/nvidia-installer.log` |
| 安装器输出 `unable to locate a tool for rebuilding initramfs` | NVIDIA 安装器不认识 Ubuntu 26.04，属告警；脚本会在安装后手动执行 `update-initramfs -u -k all` |

---

## 7. 重新生成套件（可选）

当目标服务器的软件状态与 10.80.182.55 差异较大（`--check` 报缺依赖）时，在**能上网、装有 Docker Desktop 的 Windows 机器**上重新生成 `pkgs/`：

1. 从目标服务器取回 dpkg 状态文件，保存为 `C:\Users\zzz\voxelyre-offline\target-status`：

   ```bash
   # 在目标服务器上
   cat /var/lib/dpkg/status > target-status
   ```

2. 运行下载脚本（在 `ubuntu:26.04` 容器里，用清华镜像解析依赖，只下载目标机缺少或需升级的包）：

   ```powershell
   docker run --rm --platform linux/amd64 -v C:\Users\zzz\voxelyre-offline:/out docker.1ms.run/library/ubuntu:26.04 bash /out/fetch-2604.sh
   ```

   NVIDIA Container Toolkit 的 4 个 deb 与发行版无关，脚本直接从已有的 `C:\Users\zzz\voxelyre-offline\pkgs\` 复制。

3. 重新生成校验文件并打包（在容器里执行）：

   ```powershell
   docker run --rm -v C:\Users\zzz\voxelyre-offline:/out docker.1ms.run/library/ubuntu:26.04 bash -c "cd /out/bundle-26.04 && sha256sum NVIDIA-*.run install.sh fetch-2604.sh *.md pkgs/*.deb > SHA256SUMS && tar -cf /out/offline-bundle-26.04.tar -C /out bundle-26.04"
   ```

---

## 附录 A：pkgs/ 清单（84 个 deb）

见 `bundle-26.04/pkgs/` 目录，或执行 `ls pkgs`。主要包括：

- 编译工具：`gcc-15`、`g++-15`、`cpp-15`、`make`、`binutils`、`dpkg-dev`、`patch`、`libc6-dev`、`linux-libc-dev`、`libstdc++-15-dev`、`libgcc-15-dev`
- Docker：`docker-ce`、`docker-ce-cli`、`containerd.io`、`docker-buildx-plugin`、`docker-compose-plugin`、`iptables`、`nftables` 及 libnftnl/libmnl 等依赖
- NVIDIA：`nvidia-container-toolkit`、`nvidia-container-toolkit-base`、`libnvidia-container1`、`libnvidia-container-tools`
- 运行库/依赖更新：`libc6`、`libc-bin`、`libstdc++6`、`libgcc-s1`、`perl`、`libbz2-1.0`、`xz-utils` 等

## 附录 B：install.sh 全文

下面先列执行流程，再列套件内 `install.sh` 的完整内容（约 100 行，带中文注释；如有改动，以套件内文件为准）。

```
1/5 校验文件            sha256sum -c SHA256SUMS
2/5 生成本地软件源索引   用 dpkg-deb 读取每个 deb 的控制信息生成 pkgs/Packages，apt 只使用这个本地源
3/5 模拟安装            apt-get install -s，发现 Remv/E:/W: 立即中止
4/5 安装                apt-get install → 启动 docker → nvidia-ctk runtime configure → 用户加入 docker 组
5/5 安装驱动 (--driver) 检查内核头文件/Secure Boot → 屏蔽 nouveau → 重建 initramfs
                         → nouveau 已卸载才执行 .run --silent → 再重建 initramfs → nvidia-smi
```

```bash
#!/bin/bash
# Ubuntu 26.04 (resolute) 离线安装包：编译工具 + Docker + Docker Compose + NVIDIA Container Toolkit + NVIDIA 驱动
#
# 用法（root 执行，或 sudo ./install.sh ...）：
#   ./install.sh --check     只模拟安装，不改动系统
#   ./install.sh             安装 build-essential(gcc/g++/make)、Docker、Compose 插件、NVIDIA Container Toolkit，
#                            把 nvidia 运行时注册到 Docker，并把发起 sudo 的用户加入 docker 组
#   ./install.sh --driver    同上，并安装 NVIDIA 驱动；若 nouveau 仍在运行，只做屏蔽并要求重启后再执行一次
# 可选：DOCKER_USER=用户名 ./install.sh   指定加入 docker 组的用户
#
# 目录内容：
#   pkgs/          Ubuntu 26.04 的 deb 及其全部依赖（docker-ce、containerd、compose 插件、build-essential 等），
#                  以及 nvidia-container-toolkit（该包与发行版无关）
#   NVIDIA-*.run   NVIDIA 驱动，内核模块在本机编译，需要 linux-headers-$(uname -r)，且 Secure Boot 必须关闭
#   SHA256SUMS     文件校验
#   fetch-2604.sh  重新生成 pkgs/ 的下载脚本（在能上网、装有 Docker 的机器上运行，见脚本头部说明）
#
# 已验证环境：Ubuntu 26.04.1 LTS（内核 7.0.0-30）+ RTX 3060，安装后需重启一次以屏蔽 nouveau，再执行 --driver
set -euo pipefail
cd "$(dirname "$0")"
export DEBIAN_FRONTEND=noninteractive

MODE=packages
for a in "$@"; do
  case "$a" in
    --check) MODE=check ;;
    --driver) MODE=driver ;;
    *) echo "未知参数: $a"; exit 2 ;;
  esac
done
[ "$(id -u)" = 0 ] || { echo "请用 root 执行：sudo ./install.sh"; exit 1; }
if [ "$(. /etc/os-release && echo "$VERSION_ID")" != 26.04 ]; then
  echo "警告：当前系统不是 Ubuntu 26.04，这些包可能不兼容"
fi

echo "=== 1/5 校验文件 ==="
sha256sum --quiet -c SHA256SUMS

echo "=== 2/5 生成本地软件源索引 ==="
tmp=$(mktemp -d)
mkdir -p "$tmp/lists/partial" "$tmp/cache/archives/partial"
trap 'rm -rf "$tmp"; rm -f pkgs/Packages pkgs/offline.list' EXIT
: > pkgs/Packages
for f in pkgs/*.deb; do
  {
    dpkg-deb --field "$f"
    echo "Filename: ./${f#pkgs/}"
    echo "Size: $(stat -c %s "$f")"
    echo "SHA256: $(sha256sum "$f" | cut -d' ' -f1)"
    echo
  } >> pkgs/Packages
done
# 只使用本地源，索引和缓存放到临时目录，不碰系统自带的源和索引；
# 本地文件源以 root 读取（默认会降权到 _apt，可能无权访问 /home/xxx 这类 750 目录）
APT=(-o Dir::Etc::sourcelist="$PWD/pkgs/offline.list" -o Dir::Etc::sourceparts=- -o Dir::State::Lists="$tmp/lists" -o Dir::Cache="$tmp/cache" -o APT::Sandbox::User=root)
echo "deb [trusted=yes] file://$PWD/pkgs ./" > pkgs/offline.list
apt-get "${APT[@]}" update -qq

echo "=== 3/5 模拟安装 ==="
PKGS=(build-essential docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin nvidia-container-toolkit)
apt-get "${APT[@]}" install -s --no-install-recommends "${PKGS[@]}" > "$tmp/sim.log" 2>&1 || { cat "$tmp/sim.log"; exit 1; }
if grep -qE '^(Remv|E:|W:)' "$tmp/sim.log"; then
  grep -E '^(Remv|E:|W:)' "$tmp/sim.log"; echo "模拟安装发现卸载/错误，已中止"; exit 1
fi
echo "将安装 $(grep -c '^Inst' "$tmp/sim.log" || true) 个包："
awk '/^Inst/{n++; if(n<=200) print "  " $2, $NF}' "$tmp/sim.log"
if [ "$MODE" = check ]; then echo "=== 模拟结束，未改动系统 ==="; exit 0; fi

echo "=== 4/5 安装 ==="
apt-get "${APT[@]}" install -y --no-install-recommends "${PKGS[@]}"
systemctl enable --now docker
nvidia-ctk runtime configure --runtime=docker
systemctl restart docker
user="${DOCKER_USER:-${SUDO_USER:-}}"
if [ -n "$user" ] && [ "$user" != root ] && id "$user" >/dev/null 2>&1; then usermod -aG docker "$user"; fi
echo "gcc: $(gcc --version | awk 'NR==1')"
docker --version
docker compose version
nvidia-ctk --version

if [ "$MODE" != driver ]; then echo "=== 完成（未安装显卡驱动）==="; exit 0; fi

echo "=== 5/5 安装 NVIDIA 驱动 ==="
run=$(ls NVIDIA-Linux-x86_64-*.run 2>/dev/null | head -n 1 || true)
[ -n "$run" ] || { echo "未找到 NVIDIA-*.run"; exit 1; }
kv=$(uname -r)
dpkg -s "linux-headers-$kv" >/dev/null 2>&1 || { echo "缺少 linux-headers-$kv，无法编译驱动"; exit 1; }
if command -v mokutil >/dev/null 2>&1 && mokutil --sb-state 2>/dev/null | grep -q enabled; then
  echo "警告：Secure Boot 已开启，未签名的 nvidia 模块无法加载，请先在 BIOS 中关闭 Secure Boot"
fi
printf 'blacklist nouveau\noptions nouveau modeset=0\n' > /etc/modprobe.d/blacklist-nouveau.conf
update-initramfs -u -k all
if grep -q '^nouveau ' /proc/modules; then
  echo "nouveau 仍在运行，已写入屏蔽配置并重建 initramfs。请重启后再次执行：sudo $0 --driver"
  exit 3
fi
sh "$run" --silent --no-backup
# 安装器在 Ubuntu 26.04 上识别不到 initramfs 工具（静默模式下选择不重建），这里手动重建
update-initramfs -u -k all
modprobe nvidia 2>/dev/null || true
systemctl restart docker
nvidia-smi
echo "=== 全部完成，建议重启一次确认驱动随系统自动加载 ==="
```
