$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class PreviewSaveDialog {
    private delegate bool Visit(IntPtr window, IntPtr context);
    [DllImport("user32.dll")] private static extern bool EnumWindows(Visit visit, IntPtr context);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, Visit visit, IntPtr context);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr window);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr param, StringBuilder text);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr param, IntPtr data);

    private static string ControlText(IntPtr window) {
        var text = new StringBuilder(1024);
        SendMessage(window, 0x000D, (IntPtr)text.Capacity, text);
        return text.ToString();
    }

    public static bool Save(uint process, string title, string initialName) {
        IntPtr dialog = IntPtr.Zero;
        EnumWindows((window, unused) => {
            uint owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner != process) return true;
            var name = new StringBuilder(256);
            GetWindowText(window, name, name.Capacity);
            if (name.ToString() != title) return true;
            dialog = window;
            return false;
        }, IntPtr.Zero);
        if (dialog == IntPtr.Zero) return false;
        IntPtr fileName = IntPtr.Zero, save = IntPtr.Zero;
        EnumChildWindows(dialog, (window, unused) => {
            var className = new StringBuilder(256);
            GetClassName(window, className, className.Capacity);
            int id = GetDlgCtrlID(window);
            if (className.ToString() == "Edit") {
                string name = ControlText(window);
                if (id == 1001 && (name == initialName || name == initialName + ".md")) fileName = window;
            }
            if (className.ToString() == "Button") {
                if (id == 1) save = window;
            }
            return true;
        }, IntPtr.Zero);
        if (fileName == IntPtr.Zero || save == IntPtr.Zero) {
            return false;
        }
        return PostMessage(save, 0x00F5, IntPtr.Zero, IntPtr.Zero);
    }
}
'@

$stop = (Get-Date).AddSeconds(10)
do {
    if ([PreviewSaveDialog]::Save([uint32]$env:COREADER_SAVE_PID, $env:COREADER_SAVE_TITLE, $env:COREADER_SAVE_INITIAL)) {
        exit 0
    }
    Start-Sleep -Milliseconds 80
} while ((Get-Date) -lt $stop)
throw 'Could not complete the isolated preview save dialog.'
