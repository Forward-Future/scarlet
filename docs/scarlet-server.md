# Scarlet Server

Keep footage, editing requests, previews and exports on another computer. You use the usual Scarlet desktop app on macOS, Windows or Linux. The server has its own library. Setting it up leaves your current projects where they are.

## Prepare the server

Use a regular user account on Ubuntu 24.04 with systemd or a Mac with a signed-in desktop session. Both Intel/AMD and ARM64 are supported. Allow 5 GB free for the first build plus room for projects, models and updates. Leave the host awake and connected. The initial build needs internet access and can take several minutes.

- On Ubuntu, install the prerequisites with `sudo apt install python3 git curl cmake build-essential ffmpeg`. The installer requests permission to run your user services after logout using loginctl. If your administrator disables this, ask them to enable lingering for your account.
- For GPU transcription on Linux, install the NVIDIA CUDA toolkit or install Vulkan build tools (on Ubuntu, `sudo apt install libvulkan-dev glslc spirv-headers`) before building Scarlet Server. With both available, Scarlet tries CUDA first, then Vulkan. It keeps a CPU build for machines without a working GPU.
- On Mac, install the Xcode command line tools, Python 3.9 or newer, CMake and FFmpeg. With Homebrew, use `brew install python cmake ffmpeg`. The service starts at login. Lock the session instead of logging out.
- Install Chrome or Chromium for motion graphics. Video acceleration depends on the host's drivers and FFmpeg. Sign in to model providers separately using their command line tools on the server under the same user. Restart Scarlet Server after installing a provider. Your desktop credentials stay on your desktop.

## Connect once

1. In **Settings → Linked computers**, sign in to Tailscale and open **Set up Scarlet Server**.
2. For automatic discovery, connect the Tailscale app on both computers with the same account. On Linux, enable [Tailscale SSH](https://tailscale.com/docs/features/tailscale-ssh) with access for your user or set up passwordless SSH to the Tailscale IP with a trusted host key. Check the Linux username beside the computer and choose **Install Scarlet**.

   Alternatively, enter an SSH alias or `user@computer` you already use without a password, then choose **Install on server**. Use a trusted host you control. Scarlet checks its existing host key. If you prefer, expand **Install from a terminal instead** and paste the command into that computer’s terminal.
3. On your desktop, open the sign-in link and approve the server with the same Tailscale account. The server uses Scarlet’s own Tailscale connection. Leave its local port 43873 private.
4. In **New project**, choose the server in **Work from**. For an existing project use its move menu. Keep the original media available until the transfer finishes.

## Manage the server

Choose **Manage Scarlet Server** on its row to check space, active jobs, transcription and update status. Restart waits for work to finish. Turn off automatic updates to decide when to install. Check versions under **Settings → Updates**.

The service checks for stable GitHub releases every five minutes. It builds the tagged source with the release’s locked dependencies, tests an isolated import and export and keeps the previous build and a database backup. It switches when idle and returns to the previous programs if startup fails. Back up your media and library separately. A database copy alone does not contain your footage.

If a sign-in link expires, run setup again. On Ubuntu, check `journalctl --user -u scarlet-server`. On Mac, check `~/.local/share/scarlet-server/service.log`. The first build writes `install.log` in the same folder.

To stop and disable the service on Ubuntu, run `systemctl --user disable --now scarlet-server` and remove `~/.config/systemd/user/scarlet-server.service`. On Mac, run `launchctl bootout gui/$(id -u)/com.forwardfuture.scarlet-server` and remove `~/Library/LaunchAgents/com.forwardfuture.scarlet-server.plist`. Remove the computer in Linked computers and revoke it in Tailscale. Keep `~/.local/share/scarlet-server/data` until you have moved or backed up every project.
