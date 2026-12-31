# Replicate: Set Up New NOMAD Boxes Offline

Replicate turns your NOMAD into a setup station for more NOMADs. You plug a blank computer into it with an Ethernet cable, turn the computer on, and it comes back as a working NOMAD with the same Ubuntu release, the same apps, and your offline content. No internet is needed at any point, either for the new box or for this one.

You can set up several boxes at once by connecting them through a plain network switch.

---

## Before you start (needs internet once)

The new boxes install Ubuntu from files stored on this NOMAD, called the **replication kit**. Get it once, while you still have internet:

1. Go to **[Settings → Replicate](/settings/replicate)**.
2. Under **Replication kit**, click **Download kit** (about 3–4 GB).

No internet? Another NOMAD that already has a kit can give it to you. On the same page, enter that NOMAD's address under **Copy from another NOMAD**.

---

## What the new box needs

- A 64-bit Intel or AMD (x86-64) computer that can **boot from the network in UEFI mode** (PXE/"network boot"). Most PCs from the last ten years can. Turn it on in the firmware setup if it's off.
- **At least 8 GB of RAM.** The Ubuntu installer runs from memory.
- **A disk at least 25 GB larger than the content you're copying.** Your NOMAD shows the content size on the Replicate page.
- A wired Ethernet port.

> **The new box's disk is erased completely.** Only connect computers you mean to wipe.

---

## Option A: Your NOMAD has a spare Ethernet port (recommended)

Your normal network stays connected and untouched.

1. Connect the new box, or a switch with several new boxes, to the **spare** Ethernet port.
2. On **Settings → Replicate**, click **Start**.
3. Turn on the new boxes and pick network boot (often F12 or F11 at power-on).
4. Watch progress on the Replicate page. Each box beeps and turns itself off when it's done. A box that keeps beeping and stays on hit an error; the page says why.
5. Click **Stop** when you're finished.

## Option B: Your NOMAD has only one Ethernet port (Armed mode)

1. On **Settings → Replicate**, click **Arm**.
2. **Unplug your NOMAD from your network.** It only starts once the cable has been unplugged.
3. Plug the new box (or a switch with new boxes) into that same port and turn them on with network boot.
4. When every box has finished, plug your NOMAD back into your network. It disarms itself, and it also disarms automatically if nothing happens for a while.

While armed, anyone who plugs a laptop into the replication cable and opens a browser sees a live progress page.

---

## Safety: it won't disturb your network

- In Option A, NOMAD only hands out addresses on the spare port, never on the port connected to your network.
- Before it hands out any address, and every 20 seconds after that, NOMAD checks for another DHCP server (your router, for example). If it finds one, it **goes silent immediately** and shows the reason on the Replicate page. This protects you from accidentally plugging the wrong cable in.
- The replication network has no gateway and no internet. It only connects your NOMAD to the new boxes.
- Each session uses a fresh secret. A new box can only download content during the session that set it up.

---

## What gets copied

You choose categories on the Replicate page; all are on by default:

- **Information Library**: Wikipedia and every other Kiwix library
- **Maps**
- **Courses**: Kolibri channels, without learner accounts
- **AI models**
- **Books**
- **Knowledge base**: your uploaded documents, which are re-indexed on the new box
- **Translation** language models
- **Apps**: the same apps, at the same versions, as on this box
- **Settings**: theme, AI and knowledge base preferences
- **Replication kit**: lets the new box set up more boxes on its own

**Never copied:** notes, chat history, accounts and passwords. API keys and other secrets aren't copied either. Every new box gets its own fresh database and secrets.

Each new box is named `nomad-` plus a random number from 100 to 999, for example `nomad-487`. A number used by an earlier box isn't reused until all 900 have been used. The name appears in the list of boxes on the Replicate page. You also choose the login username and password for the new boxes on the Replicate page.

---

## Limitations

- **Only UEFI on x86-64 is supported.** Legacy BIOS boot and ARM computers aren't.
- On new boxes with **Secure Boot** turned on, some firmware refuses the network boot loader. If a box won't start the installer, turn off Secure Boot.
- Copied files are checked by size, not by full checksum.
- Custom apps, the Drug Reference database and NVIDIA GPU drivers aren't copied. Install them on the new box afterwards if you need them; that needs internet.
- If an app's container image isn't stored on this NOMAD, the new box doesn't get that app.

---

## Older installs: enabling Replicate

NOMAD installs from before this feature are missing the background service Replicate needs. The Replicate page tells you if it's missing. To add it, edit `/opt/project-nomad/compose.yml`:

1. Under `services:`, add:

```yaml
  provisioner:
    image: ghcr.io/crosstalk-solutions/project-nomad-sidecar-provisioner:latest
    container_name: nomad_provisioner
    restart: unless-stopped
    network_mode: host
    cap_add:
      - NET_ADMIN
      - NET_RAW
    volumes:
      - /etc/os-release:/host/os-release:ro
      - /opt/project-nomad/storage:/storage
      - nomad-replication-shared:/shared
```

2. Add `- nomad-replication-shared:/app/replication-shared` to the `admin` service's `volumes:`.
3. Under the top-level `volumes:`, add `nomad-replication-shared:`.
4. Run `sudo docker compose -p project-nomad -f /opt/project-nomad/compose.yml up -d`.
