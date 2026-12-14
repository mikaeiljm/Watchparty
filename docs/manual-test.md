# Manual two-browser test

Use two browser windows or profiles (one host, one guest). Start the app with
`./pocketbase serve` and use a direct media URL or an Aparat page URL that you
can play locally.

## Checklist

1. **Create the room (host window)**
   - Enter a room name, choose **Public** or **Private**, and select **Create room**.
   - Confirm the share link and the room-type badge appear and the status says
     you are the host.
   - Create-limit check: while this room is still open, return to the lobby in
     the same browser profile and select **Create room** again. Confirm the
     limit message and the **Open existing room** button appear. Select the
     button and confirm it returns to the existing room without creating a
     second one.

2. **Load and play (host window)**
   - Paste the video URL and select **Load video**.
   - Start playback and confirm the video plays in the host window.

3. **Join (guest window)**
   - Open the share link and select **Join room**. Confirm joining does not wait
     for the preview video to finish loading.
   - Confirm the guest video loads and starts playing without pressing Play.

4. **Private room**
   - Create a private room and confirm it is not shown in **Active rooms**.
   - Open its share link in the guest window and confirm the badge shows
     **Private room**, the guest joins normally, and playback still syncs.

5. **Playback sync**
   - On the host, pause and confirm the guest pauses.
   - On the host, play and confirm the guest resumes.
   - On the host, seek to a different time and confirm the guest follows within
     about 1.5 seconds.
   - Confirm the guest cannot control playback with the page controls.

6. **Quality and volume**
   - If the source exposes qualities, change quality on the guest and confirm
     playback continues at the new quality.
   - Change guest volume/mute and confirm it does not affect the host.

7. **Fullscreen**
   - Enter fullscreen on both windows.
   - Confirm playback and sync still work, and the fullscreen controls remain
     usable.

8. **Leaving**
   - Select **Leave Room** in the guest window and confirm it returns to the
     lobby and its presence disappears from the room list.
   - Rejoin, then select **Leave Room** in the host window and confirm the guest
     sees the room paused and the host returns to the lobby.
   - As host, rejoin or create a room and select **Delete Room**; confirm the
     guest is returned to the lobby with a deletion message.
