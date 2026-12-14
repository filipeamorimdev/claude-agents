// node --test: the read-only check and command rules (command-rules.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isReadOnly, autoApproval } from "../command-rules.mjs";

const ro = (cmd, local) => isReadOnly(cmd, "me", "/workspaces", local);

test("plain reads in its own folder run without asking", () => {
  for (const c of ["ls -la", "cat notes.txt", "grep -rn foo .", "wc -l *.txt", "cat /workspaces/me/a.txt", "sort -u a.txt",
    'grep "a b" x.txt', String.raw`grep "a\"b" x.txt`, "head -n 5 a | sort | uniq -c", "find . -name '*.md'"]) {
    assert.equal(ro(c), true, c);
  }
});

test("paths out of its folder ask", () => {
  for (const c of ["cat ../other/secret", "cat /workspaces/other/secret", "cat ~/x", "cat /etc/passwd", "cat /tmp/x",
    "ls .?/", "cat /w*/other/x", "grep --file=../x .", "grep -f../x ."]) {
    assert.equal(ro(c), false, c);
  }
});

test("a backslash in double quotes is read the way sh reads it", () => {
  // sh: one word `" x`, then /workspaces/other/secret. The check used to see one word "\" and "x /workspaces/...".
  assert.equal(ro(String.raw`cat "\" x" /workspaces/other/secret`), false);
  assert.equal(ro(String.raw`cat "\" x" ../other/secret`), false);
  assert.equal(ro(String.raw`cat "\\" ../x`), false);
});

test("an option hidden in a group of one-letter options asks", () => {
  for (const c of ["sort -uo out.txt in.txt", "sort -o out.txt in.txt", "sort --output=out.txt in.txt", "tree -fo out.txt",
    "date -us 2020-01-01", "hostname -sF name.txt", "hostname -bs", "md5sum -c sums.txt", "sha256sum --check sums.txt"]) {
    assert.equal(ro(c), false, c);
  }
  assert.equal(ro("hostname -s"), true);
});

test("commands that open files named elsewhere, or follow symlinks inside folders, ask", () => {
  for (const c of ["sort --files0-from=list", "wc --files0-from=list", "du --files0-from=list", "find -files0-from list",
    "grep -R foo .", "grep -Rn foo .", "rg -L foo", "rg --follow foo", "find -L .", "find . -follow", "tree -l",
    "diff -r a b", "ls -RL", "ls -R -L", "du -L ."]) {
    assert.equal(ro(c), false, c);
  }
});

test("symlinks out of its folder ask, once the folder is on disk", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "rules-")));
  const me = path.join(root, "me"), other = path.join(root, "other");
  mkdirSync(path.join(me, "sub"), { recursive: true }); mkdirSync(other);
  writeFileSync(path.join(other, "secret"), "x"); writeFileSync(path.join(me, "a.txt"), "a");
  symlinkSync(other, path.join(me, "out"));
  symlinkSync("../a.txt", path.join(me, "sub", "in"));
  symlinkSync("/workspaces/me/a.txt", path.join(me, "abs-in"));
  symlinkSync("sub", path.join(me, "dir-in"));
  assert.equal(ro("cat a.txt", me), true);
  assert.equal(ro("cat sub/in", me), true, "a link that stays inside is fine");
  assert.equal(ro("cat abs-in", me), true, "an absolute link into its own folder, as the sandbox names it");
  assert.equal(ro("cat dir-in/in", me), true, "links through links that stay inside");
  assert.equal(ro("cat sub/../a.txt", me), false, ".. in a word still asks");
  assert.equal(ro("cat new-file", me), true, "a file that doesn't exist yet is judged by its folder");
  assert.equal(ro("cat out/secret", me), false);
  assert.equal(ro("ls out", me), false);
  assert.equal(ro("cat /workspaces/me/out/secret", me), false);
  assert.equal(ro("cat *", me), false, "a glob that can match the link");
  assert.equal(ro("cat out/secret"), true, "without the folder only the text is checked");
});

test("links whose target exists only in the sandbox ask too (broken links here)", () => {
  const me = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), "rules-"))), "me");
  mkdirSync(path.join(me, "sub"), { recursive: true });
  // Broken in this container (there is no /workspaces here), another agent's file in the sandbox.
  symlinkSync("/workspaces/bob/secret", path.join(me, "x"));
  symlinkSync("/workspaces/bob", path.join(me, "bobdir"));
  symlinkSync("/tmp/shared", path.join(me, "t"));
  symlinkSync("../../bob/secret", path.join(me, "sub", "up"));
  symlinkSync("x", path.join(me, "chain"));
  symlinkSync("loop", path.join(me, "loop"));
  symlinkSync("/workspaces/me-not/secret", path.join(me, "prefix"));
  for (const c of ["cat x", "cat bobdir/secret", "ls bobdir", "cat t", "cat sub/up", "cat chain", "cat loop", "cat prefix",
    "cat /workspaces/me/x", "grep -n foo x", "wc -l *"]) {
    assert.equal(ro(c, me), false, c);
  }
  assert.equal(ro("cat sub", me), true);
  assert.equal(ro("cat sub/new/deeper.txt", me), true, "a path that doesn't exist yet");
});

test("exact and prefix rules", () => {
  const rules = [{ id: 1, kind: "prefix", pattern: "git status", lan: "none" }, { id: 2, kind: "exact", pattern: "df -h", lan: "none" }];
  assert.deepEqual(autoApproval(rules, "git status -s"), { rules: [1], lan: "none" });
  assert.equal(autoApproval(rules, "git status; rm -rf ."), null);
  assert.equal(autoApproval(rules, "git status 'x'"), null);
  assert.equal(autoApproval(rules, "git statusx"), null);
  assert.deepEqual(autoApproval(rules, "df -h"), { rules: [2], lan: "none" });
  assert.equal(autoApproval(rules, "df -h /"), null);
});

// ----- reads on a granted device (lan-ssh, lan curl) -----
import { readOnlyApproval } from "../command-rules.mjs";
const roa = (cmd) => readOnlyApproval(cmd, "me", "/workspaces", null);

test("read-only commands on a device run without asking, with the LAN access they need", () => {
  for (const c of ["lan-ssh pi df -h", "lan-ssh pi cat /etc/os-release", "lan-ssh -l admin --login PI_LOGIN pi uptime",
    "lan-ssh pi systemctl status nginx", "lan-ssh pi journalctl -u nginx -n 50 --no-pager", "lan-ssh nas docker ps -a",
    "lan-ssh nas docker logs --tail 100 web", "lan-ssh pi ip -br addr", "lan-ssh router nvram get productid",
    "lan-ssh pi ls -la /var/log", "lan-ssh pi cat /var/log/syslog | grep error | wc -l", "lan-ssh 192.168.1.60 free -m"]) {
    assert.deepEqual(roa(c), { lan: "full" }, c);
  }
  for (const c of ["lan curl -s http://192.168.1.50:8123/api/states", "lan curl -sS -H 'Accept: application/json' http://10.0.0.5/x | jq .",
    "lan curl -s 'http://192.168.1.50:8123/api/history?a=1&b=2'", "lan curl -I http://192.168.1.50/"]) {
    assert.deepEqual(roa(c), { lan: "read" }, c);
  }
  assert.deepEqual(roa("ls -la"), { lan: "none" });
});

test("changes, private data and tricks on a device still ask, with sudo too", () => {
  for (const c of ["lan-ssh pi rm -rf /tmp/x", "lan-ssh pi systemctl restart nginx", "lan-ssh --sudo PI pi cat /var/log/auth.log",
    "lan-ssh pi sudo cat /etc/hostname", "lan-ssh pi cat /etc/shadow", "lan-ssh pi cat /home/pi/.ssh/id_rsa", "lan-ssh pi cat app/.env",
    "lan-ssh pi cat /proc/1/environ", "lan-ssh router nvram get wl0_wpa_psk", "lan-ssh router nvram show", "lan-ssh pi printenv",
    "lan-ssh pi grep -r password /etc", "lan-ssh pi cat 'x; reboot'", "lan-ssh pi cat x\;reboot", "lan-ssh pi ls *.log",
    "lan-ssh pi ls ~", "lan-ssh pi docker rm web", "lan-ssh pi docker inspect web", "lan-ssh pi ip link set eth0 down",
    "lan-ssh pi dmesg -c", "lan-ssh pi ss -K dst 1.2.3.4", "lan-ssh pi journalctl --vacuum-size=1M", "lan-ssh pi find / -delete",
    "lan-ssh pi mount /dev/sda1 /mnt", "lan-ssh pi top", "lan-ssh pi sh -c ls", "lan-ssh pi", "lan-ssh pi cat ~/notes"]) {
    assert.equal(roa(c), null, c);
  }
  for (const c of ["lan curl -s -o out http://192.168.1.50/", "lan curl -X POST http://192.168.1.50/", "lan curl -d a=1 http://192.168.1.50/",
    "lan curl -s https://example.com/", "lan curl -s http://192.168.1.50/ -w '%output{x}'", "lan curl -K cfg http://192.168.1.50/",
    "lan curl --noproxy '*' http://192.168.1.50/", "lan curl -H @hdrs http://192.168.1.50/", "curl -s http://192.168.1.50/",
    "lan curl -s http://8.8.8.8/", "lan wget http://192.168.1.50/", "lan curl -s http://192.168.1.50/ > x"]) {
    assert.equal(roa(c), null, c);
  }
});

test("any read-only command on a device runs without asking, a quoted pipeline of them too", () => {
  for (const c of ["lan-ssh pi 'journalctl -u nginx -n 200 | grep -i error | tail -n 20'", "lan-ssh pi \"ps aux | grep nginx\"",
    "lan-ssh pi grep -i 'connection refused' /var/log/syslog", "lan-ssh pi 'zcat /var/log/syslog.2.gz | grep -c error'",
    "lan-ssh nas \"docker ps --format '{{.Names}} {{.Status}}'\"", "lan-ssh nas docker compose ps", "lan-ssh nas docker logs dev",
    "lan-ssh nas docker container stats --no-stream", "lan-ssh pi systemctl", "lan-ssh pi systemctl cat nginx", "lan-ssh pi systemctl list-dependencies",
    "lan-ssh pi timedatectl", "lan-ssh pi hostnamectl", "lan-ssh pi systemd-analyze blame", "lan-ssh pi service nginx status",
    "lan-ssh pi crontab -l", "lan-ssh pi sysctl net.ipv4.ip_forward", "lan-ssh pi sysctl -a", "lan-ssh pi iptables -nvL",
    "lan-ssh pi iptables -t nat -S", "lan-ssh pi nft list ruleset", "lan-ssh pi ufw status verbose", "lan-ssh pi ifconfig eth0",
    "lan-ssh pi route -n", "lan-ssh pi arp -an", "lan-ssh pi ethtool eth0", "lan-ssh pi wg show", "lan-ssh pi tailscale status",
    "lan-ssh pi vcgencmd measure_temp", "lan-ssh pi vcgencmd get_throttled", "lan-ssh nas smartctl -a /dev/sda", "lan-ssh nas fdisk -l",
    "lan-ssh nas mdadm --detail /dev/md0", "lan-ssh nas lsblk -f /dev/sda", "lan-ssh nas btrfs filesystem df /", "lan-ssh nas zpool status",
    "lan-ssh nas swapon --show", "lan-ssh pi ls -l /dev/disk/by-uuid", "lan-ssh pi kubectl get pods -A", "lan-ssh pi kubectl logs web --tail 50",
    "lan-ssh pi dpkg-query -W nginx", "lan-ssh router opkg list-installed", "lan-ssh pi apk info", "lan-ssh pi pip3 list", "lan-ssh pi node --version",
    "lan-ssh pi strings /usr/bin/x", "lan-ssh pi  df   -h", "lan-ssh pi\tuptime", "lan-ssh pi 'cat /etc/hosts' | grep -c x"]) {
    assert.deepEqual(roa(c), { lan: "full" }, c);
  }
});

test("on a device, what the device's shell would read as more than reading still asks", () => {
  for (const c of ["lan-ssh pi 'cat x\nreboot'", "lan-ssh pi \"cat x\nreboot\"", "lan-ssh pi 'cat x\rreboot'", "lan-ssh pi 'cat x; reboot'",
    "lan-ssh pi 'cat x && reboot'", "lan-ssh pi 'cat x' '&&' reboot", "lan-ssh pi cat x '|' sh", "lan-ssh pi 'cat x | sh'",
    "lan-ssh pi 'cat x || reboot'", "lan-ssh pi 'cat x > /etc/motd'", "lan-ssh pi 'echo $HOME'", "lan-ssh pi \"cat \\$(reboot)\"",
    "lan-ssh pi 'cat `reboot`'", "lan-ssh pi 'ls /var/log/*.log'", "lan-ssh pi 'cat ~/notes'", "lan-ssh pi 'cat ~root/x'",
    "lan-ssh pi \"grep 'a|b' f\"", "lan-ssh pi grep 'a|b' f", "lan-ssh pi 'cat (x)'", "lan-ssh nas docker ps --format '{{.Names}}'",
    "lan-ssh pi cat /etc/sha''dow", "lan-ssh pi \"cat /etc/sha'dow'\"", "lan-ssh pi 'cat /etc/os-release | cat /home/pi/.ssh/id_rsa'",
    "lan-ssh pi 'LD_PRELOAD=/x.so cat f'", "lan-ssh pi '/bin/cat f | sh'", "lan-ssh pi \"cat x\\\\;reboot\"",
    "lan-ssh pi cat /dev/watchdog", "lan-ssh pi smartctl -a /dev/watchdog", "lan-ssh pi cat /dev/sda", "lan-ssh pi strings /dev/mmcblk0",
    "lan-ssh pi cat /proc/kmsg", "lan-ssh pi cat /proc/kcore", "lan-ssh pi cat /proc/1/mem", "lan-ssh pi cat /proc/1/root/dev/sda",
    "lan-ssh pi cat /sys/../dev/sda", "lan-ssh pi cat ../../dev/sda", "lan-ssh pi fdisk /dev/sda"]) {
    assert.equal(roa(c), null, c);
  }
});

test("on a device, the forms of a read-only tool that change something ask", () => {
  for (const c of ["lan-ssh pi sysctl -w net.ipv4.ip_forward=1", "lan-ssh pi sysctl net.ipv4.ip_forward=1", "lan-ssh pi sysctl -p",
    "lan-ssh pi sysctl --system", "lan-ssh pi iptables -F", "lan-ssh pi iptables -L -Z", "lan-ssh pi iptables -nvLZ",
    "lan-ssh pi iptables -A INPUT -j DROP", "lan-ssh pi iptables -L --modprobe=/x", "lan-ssh pi iptables-save -f /etc/x",
    "lan-ssh pi nft flush ruleset", "lan-ssh pi nft -f rules.nft", "lan-ssh pi ufw disable", "lan-ssh pi ifconfig eth0 down",
    "lan-ssh pi route add default gw 1.2.3.4", "lan-ssh pi arp -d 1.2.3.4", "lan-ssh pi ethtool -s eth0 speed 100",
    "lan-ssh pi wg show wg0 private-key", "lan-ssh pi wg set wg0 peer x", "lan-ssh pi tailscale down", "lan-ssh pi smartctl -t short /dev/sda",
    "lan-ssh pi smartctl -s off /dev/sda", "lan-ssh pi hostnamectl set-hostname x", "lan-ssh pi timedatectl set-time 12:00",
    "lan-ssh pi timedatectl -H other status", "lan-ssh pi systemctl -H other status", "lan-ssh pi systemctl stop nginx",
    "lan-ssh pi systemctl daemon-reload", "lan-ssh pi service nginx restart", "lan-ssh pi crontab -r", "lan-ssh pi crontab x",
    "lan-ssh pi vcgencmd display_power 0", "lan-ssh pi mdadm --stop /dev/md0", "lan-ssh pi btrfs device stats -z /dev/sda",
    "lan-ssh pi btrfs subvolume delete /x", "lan-ssh pi fuser -k 80/tcp", "lan-ssh pi lshw -dump x.db", "lan-ssh pi sar -o x",
    "lan-ssh pi zstdcat -o out x.zst", "lan-ssh pi docker compose config", "lan-ssh pi docker compose down", "lan-ssh pi docker exec web sh",
    "lan-ssh pi docker container inspect web", "lan-ssh pi docker image rm x", "lan-ssh pi kubectl delete pod web",
    "lan-ssh pi kubectl exec web -- sh", "lan-ssh pi kubectl get secrets", "lan-ssh pi helm uninstall x", "lan-ssh pi opkg install x",
    "lan-ssh pi apk add x", "lan-ssh pi snap remove x", "lan-ssh pi pip install x", "lan-ssh pi node x.js", "lan-ssh pi python3 -c x",
    "lan-ssh pi npm version patch", "lan-ssh pi git pull"]) {
    assert.equal(roa(c), null, c);
  }
});

test("read-only commands run as root (--sudo) without asking too", () => {
  for (const c of ["lan-ssh --sudo PI_PASSWORD pi journalctl -n 50 --no-pager", "lan-ssh -l admin --login PI --sudo PI pi iptables -nvL",
    "lan-ssh --sudo=PI pi 'docker ps | grep web'", "lan-ssh --sudo PI nas smartctl -a /dev/sda", "lan-ssh --sudo PI pi cat /var/log/syslog",
    "lan-ssh --sudo PI pi dmesg -T", "lan-ssh --sudo PI pi ss -tlnp", "lan-ssh --sudo PI pi lsof -i :80", "lan-ssh --sudo PI pi wg show",
    "lan-ssh --sudo PI pi ls -la /root", "lan-ssh --sudo PI pi 'find /etc -name nginx.conf'", "lan-ssh --login PI --sudo PI -- pi ufw status"]) {
    assert.deepEqual(roa(c), { lan: "full" }, c);
  }
  for (const c of ["lan-ssh --sudo PI pi systemctl restart nginx", "lan-ssh --sudo PI pi cat /etc/shadow", "lan-ssh --sudo PI pi cat /root/.ssh/id_rsa",
    "lan-ssh --sudo PI pi cat /dev/watchdog", "lan-ssh --sudo PI pi cat /dev/sda", "lan-ssh --sudo PI pi 'cat x; reboot'", "lan-ssh --sudo PI pi apt-get update",
    "lan-ssh --sudo= pi cat x", "lan-ssh --sudo", "lan-ssh --sudo PI pi", "lan-ssh --sudo PI pi kubectl get pods", "lan-ssh --sudo PI pi pip3 list",
    "lan-ssh --sudo PI pi node --version", "lan-ssh --sudo PI pi podman ps", "lan-ssh --su PI pi cat x"]) {
    assert.equal(roa(c), null, c);
  }
});

test("reads that take data from someone else, or write despite the name, ask", () => {
  for (const c of ["lan-ssh pi cat /proc/123/fd/0", "lan-ssh --sudo PI pi cat /proc/1/task/1/fd/3", "lan-ssh --sudo PI pi cat /proc/1/task/1/mem",
    "lan-ssh --sudo PI pi cat /sys/kernel/tracing/trace_pipe", "lan-ssh --sudo PI pi cat /sys/kernel/debug/x", "lan-ssh --sudo PI pi ls /sys/kernel/debug",
    "lan-ssh pi journalctl --cursor-file=/home/pi/x", "lan-ssh --sudo PI pi journalctl --cursor-file /etc/passwd", "lan-ssh --sudo PI pi lastlog -C -u pi",
    "lan-ssh --sudo PI pi lastlog --set -u pi"]) {
    assert.equal(roa(c), null, c);
  }
  assert.deepEqual(roa("lan-ssh --sudo PI pi cat /proc/1/status"), { lan: "full" });
  assert.deepEqual(roa("lan-ssh --sudo PI pi lastlog -u pi"), { lan: "full" });
});

test("a tab or a run of spaces is read the way sh reads it, in its own folder too", () => {
  assert.equal(ro("cat a.txt\t/etc/passwd"), false);
  assert.equal(ro("cat\t../x"), false);
  assert.equal(ro("ls  -la"), true);
  assert.equal(ro("cat 'a\nb'"), true, "a name with a line break in it, in its own folder");
});

test("isReadOnly stays about the agent's own folder", () => {
  assert.equal(isReadOnly("lan-ssh pi df -h", "me"), false);
  assert.equal(isReadOnly("cat notes.txt", "me"), true);
});
