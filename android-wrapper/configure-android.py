import sys
import subprocess
from pathlib import Path


def main() -> None:
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        raise SystemExit("Usage: configure-android.py <app_url>")

    app_url = sys.argv[1].strip().rstrip("/")
    root = Path(__file__).resolve().parent.parent
    android_dir = root / "apkbuild" / "android"
    java_dest = (
        android_dir
        / "app"
        / "src"
        / "main"
        / "java"
        / "com"
        / "eva"
        / "download"
        / "MainActivity.java"
    )
    manifest_path = android_dir / "app" / "src" / "main" / "AndroidManifest.xml"

    # 1. Copy MainActivity.java with resolved APP_BASE_URL
    src_java = (root / "android-wrapper" / "MainActivity.java").read_text(encoding="utf-8")
    java_dest.parent.mkdir(parents=True, exist_ok=True)
    java_dest.write_text(src_java.replace("__EVA_APP_URL__", app_url), encoding="utf-8")

    # 2. Patch AndroidManifest.xml with singleTask, Share Target (ACTION_SEND), ACTION_VIEW, and storage permissions
    manifest = manifest_path.read_text(encoding="utf-8")
    if 'android:launchMode=' not in manifest:
        manifest = manifest.replace(
            'android:name=".MainActivity"',
            'android:name=".MainActivity"\n            android:launchMode="singleTask"',
            1,
        )

    share_filters = """
            <intent-filter>
                <action android:name="android.intent.action.SEND" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="text/plain" />
            </intent-filter>
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="http" />
                <data android:scheme="https" />
            </intent-filter>"""
    if "android.intent.action.SEND" not in manifest:
        manifest = manifest.replace("</activity>", share_filters + "\n        </activity>", 1)

    perms = (
        '    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28" />\n'
        '    <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />\n'
    )
    if "WRITE_EXTERNAL_STORAGE" not in manifest:
        manifest = manifest.replace(
            '<uses-permission android:name="android.permission.INTERNET"',
            perms + '    <uses-permission android:name="android.permission.INTERNET"',
            1,
        )

    manifest_path.write_text(manifest, encoding="utf-8")

    # 3. Generate Android launcher icons from public/icons/icon-512.png
    icon_src = root / "public" / "icons" / "icon-512.png"
    if icon_src.is_file():
        try:
            from PIL import Image
        except ImportError:
            try:
                subprocess.check_call(
                    [sys.executable, "-m", "pip", "install", "--quiet", "--break-system-packages", "pillow"]
                )
            except subprocess.CalledProcessError:
                subprocess.check_call([sys.executable, "-m", "pip", "install", "--quiet", "pillow"])
            from PIL import Image

        img = Image.open(icon_src).convert("RGBA")
        res_dir = android_dir / "app" / "src" / "main" / "res"
        densities = {
            "mipmap-mdpi": (48, 108),
            "mipmap-hdpi": (72, 162),
            "mipmap-xhdpi": (96, 216),
            "mipmap-xxhdpi": (144, 324),
            "mipmap-xxxhdpi": (192, 432),
        }
        for folder, (icon_px, fg_px) in densities.items():
            d = res_dir / folder
            d.mkdir(parents=True, exist_ok=True)
            resized = img.resize((icon_px, icon_px), Image.Resampling.LANCZOS)
            resized.save(d / "ic_launcher.png")
            resized.save(d / "ic_launcher_round.png")

            # Adaptive foreground with safe 66% center zone
            canvas = Image.new("RGBA", (fg_px, fg_px), (0, 0, 0, 0))
            inner_px = max(1, int(fg_px * 0.66))
            inner = img.resize((inner_px, inner_px), Image.Resampling.LANCZOS)
            offset = (fg_px - inner_px) // 2
            canvas.paste(inner, (offset, offset), inner)
            canvas.save(d / "ic_launcher_foreground.png")

        bg_xml = res_dir / "values" / "ic_launcher_background.xml"
        bg_xml.parent.mkdir(parents=True, exist_ok=True)
        bg_xml.write_text(
            '<?xml version="1.0" encoding="utf-8"?>\n'
            "<resources>\n"
            '    <color name="ic_launcher_background">#F4F1EA</color>\n'
            "</resources>\n",
            encoding="utf-8",
        )


if __name__ == "__main__":
    main()
