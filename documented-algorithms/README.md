# JCIM matching algorithm guide

This directory contains the plain-language guide to the matching algorithms and core application design decisions for Jefferson County IT, with diagrams and examples.

- `JCIM-Algorithm-Guide.pdf` is the finished guide.
- `algorithms.tex` is the editable LaTeX source.

## Build from source

Install XeLaTeX and Latexmk, including the packages and fonts used by the user manual (PGF/TikZ, TeX Gyre, and Latin Modern). From this directory, run:

```sh
latexmk -xelatex -interaction=nonstopmode -halt-on-error -outdir=build -jobname=JCIM-Algorithm-Guide algorithms.tex
```

The rebuilt PDF is `build/JCIM-Algorithm-Guide.pdf`. Copy it to this directory to replace the distributed PDF.
