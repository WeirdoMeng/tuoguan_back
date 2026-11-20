# PDF 预览中文字体

`worksheet-songti.woff2` 来自 Noto Serif CJK SC Regular，版本 Serif2.003。它为导出文件使用的 STSong-Light 提供宋体替代字形。[原始字体](https://github.com/notofonts/noto-cjk/blob/Serif2.003/Serif/OTF/SimplifiedChinese/NotoSerifCJKsc-Regular.otf) · [OFL 1.1](OFL.txt)

© 2017–2024 Adobe.

字体保留字帖支持的 U+3007 和 U+4E00–9FFF，使用 FontTools 缩为 WOFF2。部署时随后台的 `assets/pdf-preview` 一起发布。

```sh
pyftsubset NotoSerifCJKsc-Regular.otf --unicodes=U+3007,U+4E00-9FFF --no-hinting --layout-features='' --flavor=woff2 --output-file=worksheet-songti.woff2
```
