#define WIN32_LEAN_AND_MEAN
#include <windows.h>

/* The parent supplies the absolute executable path and a single DOS drive root. */
void WINAPI mainCRTStartup(void)
{
    const WCHAR *arg = GetCommandLineW();
    const WCHAR end = *arg == L'"' ? L'"' : L' ';
    if (*arg == L'"') ++arg;
    while (*arg && *arg != end) ++arg;
    if (end == L'"' && *arg == L'"') ++arg;
    if (*arg != L' ' && *arg != L'\t') ExitProcess(2);
    while (*arg == L' ' || *arg == L'\t') ++arg;

    const WCHAR letter = *arg;
    if (!((letter >= L'A' && letter <= L'Z') ||
          (letter >= L'a' && letter <= L'z')) ||
        arg[1] != L':' || arg[2] != L'\\' || arg[3] != L'\0') {
        ExitProcess(2);
    }

    const UINT type = GetDriveTypeW(arg);
    if (type > DRIVE_RAMDISK) ExitProcess(3);

    const char digit = (char)('0' + type);
    DWORD written = 0;
    if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), &digit, 1, &written, NULL) ||
        written != 1) {
        ExitProcess(3);
    }
    ExitProcess(0);
}
