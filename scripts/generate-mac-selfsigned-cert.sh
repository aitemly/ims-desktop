#!/usr/bin/env bash
# 生成用于 macOS 自动更新（Squirrel.Mac）的固定自签代码签名证书（.p12）。
# 关键约束：证书指纹（DR 中的 certificate root）一旦生成不可更换；丢失后重新生成会导致
# 老客户端无法自动安装新版本，用户必须手动下载安装一次新包。
set -euo pipefail

OUT_DIR="${1:-build/selfsigned-cert}"
COMMON_NAME="${MAC_CERT_COMMON_NAME:-IMS Desktop Updater}"
# P12_PASSWORD 必须由使用者显式提供，避免误用空密码
if [ -z "${P12_PASSWORD:-}" ]; then
  echo "请先设置环境变量 P12_PASSWORD（导出 .p12 的密码，将用作 CI 的 CSC_KEY_PASSWORD）。" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
KEY="$OUT_DIR/ims-updater.key"
CRT="$OUT_DIR/ims-updater.crt"
P12="$OUT_DIR/ims-updater.p12"
EXT="$OUT_DIR/cert-ext.cnf"

cat > "$EXT" <<'EOF'
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
EOF

openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$KEY" -out "$CRT" \
  -days 3650 -sha256 \
  -subj "/CN=${COMMON_NAME}/O=IMS/C=CN" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature" \
  -addext "extendedKeyUsage=critical,codeSigning" 2>/dev/null

# macOS 钥匙串导入要求兼容的 PBE/MAC 算法（默认 RC2/PBES2 会报 MAC verification failed）
openssl pkcs12 -export -out "$P12" -inkey "$KEY" -in "$CRT" \
  -passout "pass:${P12_PASSWORD}" \
  -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES -macalg sha1 \
  -name "$COMMON_NAME"

rm -f "$EXT"
chmod 600 "$KEY" "$P12"

echo "已生成："
echo "  证书 PEM: $CRT"
echo "  PKCS#12:  $P12（请妥善离线保管，切勿提交到仓库或删除重生成）"
echo ""
echo "GitHub Actions Secrets 配置方法："
echo "  CSC_LINK        = $(printf '在 macOS 上执行：base64 -i "%s" | pbcopy 后粘贴到 Secret' "$P12")"
echo "  CSC_KEY_PASSWORD = 生成时设置的 P12_PASSWORD"
echo ""
echo "本地钥匙串签名（可选）："
echo "  security import \"$P12\" -k ~/Library/Keychains/login.keychain-db -P \"\$P12_PASSWORD\" -T /usr/bin/codesign"
