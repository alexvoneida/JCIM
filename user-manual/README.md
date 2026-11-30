# JCIM user manual

This directory contains the coordinator manual for Jeffco Internship Matching 0.1.0. The LaTeX source uses annotated captures from the desktop application with fictional practice data.

- `JCIM-User-Manual.pdf` is the finished US Letter manual, with linked contents and PDF bookmarks.
- `manual.tex` is the editable source.
- `images/` contains the annotated screenshots used in the manual.

## Build from source

Install XeLaTeX and Latexmk with the LaTeX packages and fonts used in `manual.tex` (including PGF/TikZ, TeX Gyre, and Latin Modern). From this directory, run:

```sh
latexmk -xelatex -interaction=nonstopmode -halt-on-error -outdir=build -jobname=JCIM-User-Manual manual.tex
```

The rebuilt PDF is in `build/JCIM-User-Manual.pdf`. When replacing a screenshot, keep its numbered markers in sync with the corresponding instructions in `manual.tex`.
