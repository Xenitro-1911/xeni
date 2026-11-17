Xeni for Windows (x64 ZIP)

Extract the entire ZIP to a fixed folder of your choice, for example
C:\Users\YourName\Apps\Xeni. Run Xeni.exe from that folder. Do not run it
inside the ZIP, and keep all extracted files together. Administrator rights
are not required. There is no installer or uninstaller.

Start with Windows is off by default. Enable it in Xeni's Settings or its
right-click menu only after choosing the folder you intend to keep.
Do not move the folder while Start with Windows is on.

Before moving or deleting Xeni:
1. Turn off Start with Windows in Xeni, even if you previously disabled it
   in Task Manager (Task Manager disables the entry but does not remove it).
2. Quit Xeni and wait for XeniMedia.exe to exit.
3. Move or delete the entire folder. After moving, run Xeni.exe from its
   new folder and opt in to Start with Windows again if desired.
If a folder was moved accidentally, launching Xeni.exe manually from the
new location repairs its saved startup path without re-enabling an entry
that was disabled in Task Manager.

To update:
1. Quit Xeni and wait for its media helper to exit.
2. Extract every file from the new ZIP over the same folder, replacing
   existing files. Do not merge files while Xeni is running.
3. Run Xeni.exe from the same location.

Settings and saved content remain in your per-user %APPDATA%\Xeni folder;
they are not stored beside Xeni.exe and are not removed when its folder
is deleted. Temporary shelf files use your Windows temporary directory.
Copies launched by the same Windows user share the same data and startup
entry. Keep only one active copy.

Settings > Snippets defaults to Paste into any app, with an empty Never
paste into list of executable paths. Turning the switch off requires a
verified writable native Edit/RichEdit control. Blocks always copy only.
The old trusted-app entries are removed, not converted into blocks.
Window and process identity, focus and other paste safeguards still apply.
For other controls, administrator apps, changed targets, or held modifier
keys, Xeni leaves the snippet on the clipboard and asks you to paste it
manually with Ctrl+V. Successful automatic paste restores the previous
clipboard after a short delay, unless another application changed it.
