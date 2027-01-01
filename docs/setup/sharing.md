# Watch on other screens

Lumex can send your movies to a phone, tablet, computer or TV. Everything is off until you turn it on, and it only works while Lumex runs and the computer is awake.

Open **Sharing** in Lumex. Each way to watch has its own switch, and they can all be on at once.

| Switch | Watch on | Where | How a device gets in |
| --- | --- | --- | --- |
| **At home** | Any browser | Your home network | QR code or six-digit code |
| **Away from home** | Any browser | Anywhere, through [Tailscale](https://tailscale.com) | QR code or six-digit code |
| **Away from home**, with [your own domain](#your-own-domain) | Any browser | Tailscale only, or anywhere | Viewer password |
| **TVs** | TVs and players with DLNA | Your home network | You approve each one |

None of these need a sync server or an account with Lumex.

## At home

1. Turn on **At home**. If your firewall asks, allow Lumex.
2. Scan the QR code with a phone on the same Wi-Fi. On a computer, open the address shown and type the code.

Each device connects once and stays allowed until you choose **Remove** under **Devices**. It may need a new code if the address it uses changes. Quality is chosen in the player while you watch.

- **It doesn't open:** try the backup address behind the ⓘ next to the QR code. Guest networks often keep devices apart, so use the same Wi-Fi as the computer.
- **It says Paused:** the computer is on another network than the one you turned this on for. It comes back at home.
- This connection is not encrypted, so use it only on a network you trust.

## Away from home

[Tailscale](https://tailscale.com) connects your own devices privately, without router settings or a domain.

1. Install Tailscale on the computer and the phone, and sign in to the same network on both.
2. Turn on **Away from home**.
3. Scan the QR code, or open the address and type the code.

Keep Tailscale connected on both while you watch. It encrypts the connection, and nothing is open to the internet.

### Your own domain

For advanced users. With your own domain, people sign in at your web address with a viewer password. The domain must use Cloudflare. First turn on **Settings → Labs → Public Web Share Gateway**.

**On a Mac:**

1. At Cloudflare, open **API Tokens** and create a token with the template **Edit zone DNS**, for your domain only. It can change every DNS record of that domain, but can't reach your other domains, payments or Cloudflare login.
2. In Lumex, open **Sharing → Away from home** and choose **Use your own domain**.
3. Enter the web address (such as `watch.example.com`), the token and a viewer password, and choose who can open it. macOS asks for an administrator password once.

Lumex downloads and checks what it needs, which takes a few minutes the first time. Then turn on **Away from home**. **Repair**, **Update** and **Remove** are under **Manage your domain** there. To keep sharing after a restart, turn on **Share when I sign in to this computer** on the same page. Details: [Mac hosting](../../gateway/mac-host/README.md).

**On Windows,** follow [Windows hosting](../../deploy/windows/web-share/README.md).

Without a domain on a computer, **Away from home** always uses Tailscale there, so there is no **Public** choice.

Both your PC and your Mac can be set up for the same address. Turn **Away from home** off on one and on at the other, and the address moves within a couple of minutes. Each computer has its own viewer password and remembered devices, so choose the same password on both. For **Public**, your router must also forward port 443 to the computer that shares.

Once it is set up, **Away from home** turns your domain on and off, and you choose who can open it:

- **Tailscale only:** the device needs Tailscale connected.
- **Public:** the sign-in page is open to the internet.

Both ask for the viewer password. Switching can take a couple of minutes to reach every device. The Tailscale address without the domain stays available as a backup under **Advanced → Plain Tailscale address**.

## TVs (DLNA)

1. Turn on **TVs**.
2. On the TV, open the media player or source list and pick Lumex.
3. Approve the TV in Lumex the first time.

DLNA only works on your home network and is not encrypted. It stops when your network changes and, by default, after 30 idle minutes. Separate SRT subtitles work, and picture subtitles are drawn into the video. A TV can't change bitrate or quality, so set those under **TVs** on the Sharing page. **TV settings** has the same limits, plus which movies TVs can see.

Browsers choose quality in the player, at home and away from home.

## Good to know

- Converted qualities and TV limits need NVIDIA or Apple silicon. Other computers share the original. See [hardware support](../reference/hardware-support.md).
- Everyone who watches in a browser shares the same Favorites, Watchlist and progress. They can't upload, rename or delete anything.
- To see or control sharing from another computer, see [Control sharing on another computer](cloud-sync.md#control-sharing-on-another-computer).
- How Lumex limits what other devices can reach: [media safety](../reference/media-safety.md#browser-streaming).
