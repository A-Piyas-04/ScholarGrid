# How the paper collection is built

ScholarGrid finds papers only in its own stored collection. This page explains how that collection is made, what was
run, and how to repeat it. Kaggle is optional and not part of this process.

## Where each step runs

| Step | Where | Command or file |
|---|---|---|
| Select papers (arXiv metadata snapshot + newer papers) | Your computer | `python -m scholargrid.collection build`, then `topup` |
| Pack and upload inputs | Your computer → public GitHub release | `cloud/prepare_inputs.py` |
| Turn papers into vectors | GitHub Actions, several machines at once | `cloud/jobs.py embed` |
| Areas, map, keyword index, names, trends | GitHub Actions, one machine | `cloud/jobs.py analyze` |
| Download citations | Your computer, in the background | `python -m scholargrid.citations fetch` |
| Combine everything into a release | Your computer | `python -m scholargrid.assemble` |

GitHub's standard machines have 4 processor cores, 16 GB of memory and no graphics card, and are free for public
repositories. A job may run for 6 hours.

## What is public and what is not

The release `collection-inputs-1` and the files attached to each build run can be downloaded by others. They hold
arXiv titles, abstracts and metadata, the open `bge-small-en-v1.5` model, a plain list of method, task and dataset
names, and results computed from those. Citation data, API keys, quotes from papers and app data stay on your computer.
The build workflow uses no secrets and can only read the repository.

## Running a build

1. Edit `cloud/run.json` and push it to `main`. The push starts `.github/workflows/collection-build.yml`.

   | Setting | Meaning |
   |---|---|
   | `limit` | Use an even sample of this many papers; `0` means all |
   | `parts` | Number of machines that share the embedding |
   | `finetune_pairs` | Training pairs for the fine-tuning trial; `0` skips it |

2. Watch it under **Actions → Collection build**. If a machine fails, choose *Re-run failed jobs*; finished parts are kept.
3. Download the results within 30 days (GitHub deletes them after that):

   ```
   gh run download <run id> -D data/build/gh-full
   ```

4. Combine them with the citations, then import the result as a new release:

   ```
   python -m scholargrid.assemble --results data/build/gh-full --embedder <release>/embedder --out data/build/release
   python -m scholargrid.release import data/build/release --activate
   ```

   Field names come from each field's largest areas. To use names you have checked, put them in
   `data/build/gh-full/field_names.json` as `{"0": "Language models", ...}`.

The previous release stays on disk, and Settings can switch back to it.

## Settings used

* **Papers:** every arXiv paper with a computer-science primary category since 2023, without sampling: 502,171 papers.
* **Vectors:** `BAAI/bge-small-en-v1.5`, 384 numbers per paper, title and abstract, up to 256 tokens. Machines whose
  processor supports it calculate in bf16, which gives the same vectors (cosine 0.9999 or higher) about 3 times faster.
* **Areas:** Leiden clustering on the 20 nearest neighbours of every paper, about 250 areas grouped into about 28 fields.
* **Map:** UMAP, 15 neighbours, 200 rounds.
* **Citations:** Semantic Scholar batch endpoint, 250 papers per request, without a key. Requests are often refused when
  the service is busy, and the download waits and retries. Each finished batch is saved, so it can be stopped at any time.
* **Links:** *cites* (direction kept), *shared references* (ranked by how rare the shared works are; works cited by more
  than 3,000 collection papers are ignored), *similar* (vector neighbours).

## Results

### Trial run, 2 January 2027 (10,000 papers)

* Embedding speed: 19–22 papers per second on machines without bf16, 58–61 with it.
* Analysis took 68 seconds and 2.7 GB of memory.
* Combining, loading, searching and verifying the trial release all worked.

### Fine-tuning trial: not adopted

One pass over 8,000 title → abstract pairs from papers since 2024 (learning rate 1e-5, batch 32). Both models were then
scored on papers from early 2023, which were not used in training. Rule set beforehand: switch only if the new model is at
least 0.02 better with 90% confidence.

| Test | Papers | Standard nDCG@10 | Fine-tuned nDCG@10 | Difference (90% interval) |
|---|---|---|---|---|
| Papers that cite each other | 282 | 0.288 | 0.259 | −0.029 (−0.043 to −0.014) |
| Papers sharing 5+ references | 1,597 | 0.197 | 0.186 | −0.012 (−0.016 to −0.008) |

The fine-tuned model was worse on both, so the standard model is used. About a third of the citation data was available
for this test. It was one small training recipe and does not show that fine-tuning can never help.
