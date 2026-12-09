import sys
import re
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
    print(f"Wrote {java_dest}")

    # 2. Patch AndroidManifest.xml with singleTask, Share Target (ACTION_SEND), ACTION_VIEW, and storage permissions
    manifest = manifest_path.read_text(encoding="utf-8")
    if 'android:launchMode=' not in manifest:
        if 'android:name=".MainActivity"' in manifest:
            manifest = manifest.replace(
                'android:name=".MainActivity"',
                'android:name=".MainActivity"\n            android:launchMode="singleTask"',
                1,
            )
        elif 'android:name="com.eva.download.MainActivity"' in manifest:
            manifest = manifest.replace(
                'android:name="com.eva.download.MainActivity"',
                'android:name="com.eva.download.MainActivity"\n            android:launchMode="singleTask"',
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
    print(f"Patched {manifest_path}")

    # 3. Generate Android launcher icons from public/icons/icon-512.png using Pillow (installed via actions/setup-python or apt)
    icon_src = root / "public" / "icons" / "icon-512.png"
    if icon_src.is_file():
        try:
            from PIL import Image

            resample = getattr(Image, "Resampling", Image).LANCZOS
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
                if not d.exists():
                    continue
                resized = img.resize((icon_px, icon_px), resample)
                resized.save(d / "ic_launcher.png")
                resized.save(d / "ic_launcher_round.png")

                fg_path = d / "ic_launcher_foreground.png"
                if fg_path.exists():
                    canvas = Image.new("RGBA", (fg_px, fg_px), (0, 0, 0, 0))
                    inner_px = max(1, int(fg_px * 0.66))
                    inner = img.resize((inner_px, inner_px), resample)
                    offset = (fg_px - inner_px) // 2
                    canvas.paste(inner, (offset, offset), inner)
                    canvas.save(fg_path)

            # Update existing ic_launcher_background color if present without creating duplicates
            for xml_file in (res_dir / "values").glob("*.xml"):
                text = xml_file.read_text(encoding="utf-8")
                if "ic_launcher_background" in text:
                    updated = re.sub(
                        r'(<color\s+name="ic_launcher_background"[^>]*>)[^<]+(</color>)',
                        r"\1#F4F1EA\2",
                        text,
                    )
                    if updated != text:
                        xml_file.write_text(updated, encoding="utf-8")
            print("Generated Android launcher icons from icon-512.png")
        except Exception as exc:
            print(f"Warning: skipped custom icon generation ({exc})")


if __name__ == "__main__":
    main()
