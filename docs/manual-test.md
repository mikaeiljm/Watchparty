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
   - Open the share link and confirm the invite card shows the room name, the
     message “You've been invited to a watch party”, and a **Join room** button.
   - Confirm the create button, room-name field, room-type choice, and active-room
     list are hidden.
   - Select **Join room**. Confirm joining does not wait for the preview video to
     finish loading.
   - Confirm the guest video loads and starts playing without pressing Play.
   - Open another invite link and select **Back to room list**; confirm `?room`
     is removed and the lobby is restored.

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

9. **Subtitles**
   - As host, enter an HTTP(S) `.vtt` or `.srt` URL from a server that allows
     CORS and select **Set subtitles**. Confirm playback does not pause or jump
     and the guest receives the subtitles without setting them.
   - Confirm **Subtitles: Off / On** works for both host and guest, is remembered
     after refresh, and is off by default in a fresh browser profile.
   - Test a `.srt` with Persian/RTL text and a 404 or CORS-blocked URL; confirm
     readable cues on desktop, Android, and fullscreen without covering controls,
     and a short English error while the video keeps playing.
   - As host, use **Upload subtitles** with a local `.srt`, `.vtt`, or `.zip`
     (pick an entry from the ZIP). Confirm cues appear on both host and guest
     without setting the URL, playback does not pause or jump, and a `.rar` file
     shows an unsupported-format message.
   - Confirm **-0.5s** / **+0.5s** shift cues for one browser only, are
     remembered after refresh, and reset when the subtitle changes. Confirm
     **Subtitles: Off / On** also works inside fullscreen with auto-hiding controls.
   - Change the video URL and confirm both the subtitle field and uploaded
     subtitles clear on host and guest.
