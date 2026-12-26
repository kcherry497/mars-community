![MARS · My AI Relay System](docs/mars-banner.png)

# MARS Community

**One private AI server for your phone and browser.** Run MARS on Ubuntu, connect your inference provider once, and give each person a separate account. The provider key stays on the server. Chat content goes to the configured provider for inference.

![MARS browser demo showing a question about stargazing and a reply streaming into the chat](docs/mars-demo.gif)

This short demo uses the MARS browser client with a scripted reply. [View the still screenshot](docs/screenshots/browser-chat.png).

| iPhone · Setup | iPhone · QR enrollment | Android · Setup | Android · Sign in |
| --- | --- | --- | --- |
| ![iPhone server setup](docs/screenshots/iphone-server.png) | ![iPhone sign-in with QR enrollment](docs/screenshots/iphone-login.png) | ![Android server setup](docs/screenshots/android-server.png) | ![Android sign-in](docs/screenshots/android-login.png) |

[Build the iPhone app](apps/mobile/README.md) · [Browser sign-in](docs/screenshots/browser-login.png)

The browser shows a sample conversation. The iPhone 17 Pro simulator and Android emulator show setup with an example server address.

MARS (My AI Relay System) runs a private, multi-user chat server on Ubuntu. Each account has its own history, workspace and model process. The installer builds two Electron desktop clients bound to your VM and serves them at its HTTPS download page. The server holds the provider key. Chat content sent for inference goes to Oathbreaker. Web searches and page fetches, when used, send their queries or URLs to the configured Exa service.

**[Download the Ubuntu installer](https://github.com/kcherry497/mars-community/releases/download/v0.2.0-beta.1/mars-community-ubuntu.tar.gz)** · [Beta release and checksum](https://github.com/kcherry497/mars-community/releases/tag/v0.2.0-beta.1)

Each account can choose a default model for new chats. The initial choice is DeepSeek V4.1 Flash 1214. Select a different model for any individual chat. All seven models in the bundled Oathbreaker catalog are available to select.

When you attach a file, MARS sends that turn to GLM-5.3 Flash. The next plain-text message uses your chat model again. Images can be sent directly to Oathbreaker. For DOCX, XLSX, text and PDF uploads, the server can extract document text or cell values and send them as tool results. English OCR covers up to six scanned pages per PDF. For longer scans, split the document into smaller files.

## Run the server with Docker

Oathbreaker has reserved the creator code `myairelaysystem` for MARS. Activation is pending. You can use your existing Oathbreaker API key for either installation method.

On a Linux **amd64** host, save your Oathbreaker API key in a private file called `provider.key` and set its permissions to `0600`. Set `MARS_ADDRESS` to the host's stable LAN or Tailscale IPv4 address. Use the same address and ordered account list when recreating the container.

```sh
export MARS_ADDRESS=192.168.50.20
docker pull ghcr.io/kcherry497/mars-server:latest
docker run -d --name mars --restart unless-stopped \
  -p "$MARS_ADDRESS:8443:8443" -e MARS_ADDRESS -e MARS_USERS=owner \
  --mount type=bind,src="$PWD/provider.key",dst=/run/mars-private/provider.key,readonly \
  -v mars-config:/etc/mars -v mars-state:/var/lib \
  ghcr.io/kcherry497/mars-server:latest
docker logs -f mars
```

The first start downloads checksum-pinned Electron archives and packages the Windows and Linux clients for your address. When the log says **MARS ready**, copy the public CA and issue a single-use enrollment code:

```sh
docker cp mars:/etc/mars/tls/ca.crt ./mars-ca.crt
docker exec -it mars mars-enroll owner
```

Trust the CA on your client as described below, then open **https://YOUR-ADDRESS:8443/** for the web app or **https://YOUR-ADDRESS:8443/downloads/** for desktop installers. To create several isolated accounts, set `MARS_USERS=alice,bob` on first start. Preserve **both** named volumes together when backing up or upgrading. Each published build also has a `sha-<full-git-commit>` tag.

## Install on a fresh VM

Use Ubuntu Server 24.04 LTS **x86-64** with systemd, outbound Internet, and a stable private IPv4 address reachable from the client. A bridged VM or a routed private network works. A VM behind hypervisor NAT needs additional network configuration. The installer uses TCP 8443 and leaves firewall and router rules under your control. The initial provider is Oathbreaker. A funded key is required. Installation makes one small billable test request each time.

From the directory containing the downloaded archive, run

```sh
tar -xzf mars-community-ubuntu.tar.gz
cd mars-community
sudo ./install.sh
```

Enter your API key at the hidden prompt. This creates the account **owner**. To choose accounts or select a particular LAN or already-connected Tailscale interface, set these on the **first** install instead:

```sh
sudo env MARS_USERS=alice,bob MARS_ADDRESS=192.168.50.20 ./install.sh
```

Substitute an address actually assigned to your VM. For unattended provisioning, pass the path to a protected file via `MARS_KEY_FILE`. The installer downloads pinned Bun and Electron archives and verifies their checksums, installs locked backend packages, starts systemd services, and prints the **downloads URL**, the **certificate fingerprint**, and the **enrollment command**.

## Connect over Tailscale (optional)

Install Tailscale on the Ubuntu VM and your desktop, then sign both devices into your own tailnet. On the VM, run `tailscale ip -4` and use that address for `MARS_ADDRESS` on the first install. Follow the certificate steps below for the HTTPS address the installer prints. [Tailscale setup guide](https://tailscale.com/download)

## Trust the server on each client

This release uses a private installation CA. Copy **only the public certificate** from the VM using an SSH connection whose host key you have verified:

```sh
scp your-admin@YOUR-VM:/etc/mars/tls/ca.crt mars-ca.crt
```

Compare its SHA-256 certificate fingerprint against the output on the VM console. On Linux use `openssl x509 -in mars-ca.crt -noout -sha256 -fingerprint`. On Windows use `certutil -decode mars-ca.crt mars-ca.der` followed by `certutil -hashfile mars-ca.der SHA256`. Then trust it for the intended user or machine:

- **Windows:** Run `certutil -user -addstore Root mars-ca.crt` as the Windows user who will run MARS.
- **Ubuntu desktop:** Run `sudo install -m 0644 mars-ca.crt /usr/local/share/ca-certificates/mars-ca.crt` and `sudo update-ca-certificates`. For Electron and Chromium, also import it into the current user's NSS database using the commands below. If your browser manages its own authorities, import the same public certificate there.

```sh
sudo apt-get install libnss3-tools
for db in "$HOME/.pki/nssdb" "$HOME/.local/share/pki/nssdb"; do
  mkdir -p "$db"
  test -f "$db/cert9.db" || certutil -N -d "sql:$db" --empty-password
  certutil -A -d "sql:$db" -n "MARS installation CA" -t 'C,,' -i mars-ca.crt
done
```

## Download and sign in

For a MARS mobile build with **Scan enrollment QR**, run `sudo mars-enroll --qr owner` in a private terminal on the VM. On the phone, select this server’s HTTPS address and scan the displayed QR from the sign-in screen. Choose your password to finish enrollment. Issuing a new code replaces the previous one for that account.

On an iPhone, the browser client is available in Safari at your server’s HTTPS origin. Connect the phone to your LAN or tailnet. For the installer’s private certificate, verify the public CA certificate fingerprint against the VM console before installing it on the phone. Enable trust under **Settings → General → About → Certificate Trust Settings**. Keep the CA private key on the VM. [Apple’s certificate trust instructions](https://support.apple.com/en-us/102390)

1. Open the exact `https://<VM-address>:8443/downloads/` link printed by the installer.
2. Download and run **MARS-Setup.exe** on Windows x64, or install the Linux package with `sudo apt install ./mars-desktop-amd64.deb` on an amd64 Ubuntu desktop. Launch **MARS** from the application menu. The Windows package is unsigned, so Windows may display a publisher warning. The page also links to the browser client.
3. At the VM console run `sudo mars-enroll owner`, or supply another configured username. Give that person the code privately. In MARS, choose **Set first password**, enter the username and code, choose a password of at least 15 characters, then sign in. Codes are single-use and expire in 24 hours. An administrator can reissue an unused enrollment. The command cannot reset an enrolled password.
4. Create a chat and send a message. The client uses the server address embedded during installation. Downloads contain no provider key, enrollment code, or user login.

## Operation

Run the installer again from a new source release to upgrade. It preserves the address, account list and secrets, builds in a new release directory, backs up account data before switching, and checks each gateway for readiness. A failed post-switch check attempts to reactivate the previous release. Schedule upgrades when idle. Review backups in `/var/backups/mars`: they include private credentials and chat data. Retain and protect an off-VM copy. For recovery, stop MARS services, restore a matching backup and release, then rerun provisioning before opening the server to clients.

- **Services:** `systemctl status mars-auth`, `systemctl status mars-u-owner-{gateway,model}`; use `journalctl -u <unit>` for logs. Gateway and model ports bind to loopback.
- **Storage:** Configuration and TLS keys live under `/etc/mars`. Per-user data lives under `/var/lib/mars-u-<username>`; identity data lives under `/var/lib/mars-auth`.
- **Certificate renewal:** Rerun the installer before the one-year server certificate expires. It renews the leaf within 30 days of expiry using the existing CA.
- **Scope:** The initial release supports Oathbreaker text chat. Local vision models, email recovery, iPhone distribution, Windows code signing and automatic Tailscale setup require separate configuration or release work.
- **Development:** Use Bun 1.3.12, `bun install --frozen-lockfile --ignore-scripts`, then `bun test`.

## License

MARS code is available under the [MIT License](LICENSE). The bundled DejaVu fonts retain their [upstream license](tools/fonts/COPYRIGHT). The MARS name and icon identify the project.
