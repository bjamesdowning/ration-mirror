---
title: "Import a TikTok or YouTube recipe video into Ration"
description: "Paste a TikTok, YouTube or Instagram recipe link into Ration and get a meal in Galley, ready to review and cook. Supadata pulls the captions or transcript."
date: 2026-12-05
dateModified: 2026-12-05
authorName: "Ration"
image: "/static/og/import-recipe-from-video.webp"
tags:
  - recipe import
  - Supadata
  - meal planning
  - Galley
  - YouTube recipes
  - TikTok recipes
  - Instagram recipes
  - kitchen apps
---

[Ration](https://ration.mayutic.com) is an AI kitchen app that keeps your pantry (Cargo), meals (Galley), weekly plan (Manifest), shopping list (Supply) and private nutrition (Daily Fuel) in one place. Getting your data in is usually the hardest part of kitchen planning, and automating that is one of our key features.

Paste a TikTok, YouTube or Instagram recipe link, a recipe-website URL, or a photo, and Ration turns it into a meal in Galley that you can review and cook.

When we tried building video import on our own, grabbing only the video's metadata wasn't enough. The recipe usually lives in what's said, not the caption. [Supadata](https://supadata.ai/r/CV6VH62R) is what we use to get the captions, or a transcript of the spoken audio.

This post walks through a real YouTube import, then explains what happens behind the screen.

## A real import: from a YouTube link to Galley

Start in Galley, the meals section of Ration. The menu offers **Import recipe**, alongside Generate meal and Add Meal.

![The Galley screen in the Ration iOS app, with a menu open showing Import recipe, Generate meal and Add Meal](/static/blog/import-recipe-from-video/galley-import-recipe-menu.webp)

Import recipe has a Link tab and a Photo tab. Paste a URL, or use a photo of a recipe card if that's what you have. The About import sheet explains the flow, including that an import costs 3 credits.

![The Import recipe screen in Ration, with Link and Photo tabs and the About import sheet, which explains that you review before saving and that an import uses 3 credits](/static/blog/import-recipe-from-video/import-recipe-link-and-about.webp)

In this walkthrough the link is a YouTube video, [Easiest crockpot dinner](https://www.youtube.com/watch?v=oxFlRmFUGpE). After you submit, Ration shows an Importing recipe… screen. This one says it is reading the recipe page and mapping ingredients to your inventory units.

![The Importing recipe progress screen in Ration, with a link icon and a note that the import uses 3 credits](/static/blog/import-recipe-from-video/importing-recipe-progress.webp)

When the job finishes, you get a review card — not an auto-saved meal. For this video, Ration proposed the title "Easiest crockpot dinner" and flagged the result as **Partial**: 8 ingredients (6 missing amounts) and 8 steps. It also showed where the text came from: **From post description · From captions**.

That review step is the feature, not a failure. A lot of recipe videos never say every quantity out loud. You can fill in amounts or drop a line, then tap Add to Galley.

![The review import card for Easiest crockpot dinner, marked Partial, with 8 ingredients, 6 missing amounts, 8 steps, provenance From post description and From captions, and an Add to Galley button](/static/blog/import-recipe-from-video/review-import-partial.webp)

Once you confirm, the meal in Galley keeps the description and a source link back to the original YouTube video.

![The Galley meal view for Easiest crockpot dinner, with a short description, a View source link to the YouTube video, and the start of the ingredients list](/static/blog/import-recipe-from-video/meal-view-easiest-crockpot-dinner.webp)

Ingredients land as a list, with green and red dots for what's already in Cargo and what isn't, so you can see what you still need on a Supply list.

![The imported meal's eight ingredients in Galley, with red and green dots showing what is and is not already in Cargo](/static/blog/import-recipe-from-video/meal-ingredients-cargo-stock.webp)

The eight directions become a checklist you can tick off as you go.

![The eight imported directions in the Galley meal view, shown as an unchecked cooking checklist](/static/blog/import-recipe-from-video/meal-directions-checklist.webp)

From a pasted link to a meal you can cook, with the source still attached.

## What Supadata does inside the import

A video link takes the social lane — TikTok, YouTube and Instagram. Ration gathers text first, then extracts a structured meal.

The ladder looks like this:

1. **Platform metadata.** For YouTube, the title and description. For TikTok, the public oEmbed title. For Instagram, any caption text the share sheet provides, because there is no public oEmbed to lean on.
2. **Supadata metadata.** A unified title and description for the post, which matters when the platform caption is thin.
3. **A recipe-signal check** on that written text. If the description already looks like a full recipe, Ration can skip the transcript steps.
4. If the written text is still thin — as it often is, because the recipe is in the spoken audio — **Supadata fetches native captions**.
5. If captions are missing or still thin, **Supadata transcribes the spoken audio** (speech-to-text) and returns that transcript.
6. That evidence is passed to Gemini, which extracts a title, ingredients and steps.
7. You review the result, including partial status and provenance, then confirm. Only then is the meal saved to Galley.

This walkthrough is a good example of why that ladder exists. The review card shows the text came from the post description and from captions — not from metadata alone.

An import costs 3 credits, charged when the job is queued. A partial result — ingredient names with missing amounts, or steps only — still counts as a completed import, and you review it before it lands in Galley.

## Recipe websites, and photos

The same Import recipe screen also accepts a recipe-website URL. That path starts with a plain fetch and looks for a Schema.org recipe card (JSON-LD) in the page. If the site blocks a plain fetch, or the page doesn't have enough text, Ration asks Supadata to scrape it. If the page still won't come through, the app can send the HTML as a last assist, or you can use a photo.

Photo import is a separate lane: the image goes to Gemini vision, without Supadata.

## Try it

Import recipe is in Galley on the [web app](https://ration.mayutic.com) and on iOS. Paste a recipe video or a recipe-site link, and review what comes back before you save it.

Video and website import in Ration is powered by [Supadata](https://supadata.ai/r/CV6VH62R).

## FAQ

**What is Ration's Import recipe feature?**

Import recipe is a Galley action that turns a TikTok, YouTube or Instagram video, a recipe-website URL, or a photo into a meal you can review and save. From Galley you can plan it on your Manifest, see what's already in Cargo, and cook from a checklist.

**How does Ration import a recipe from a YouTube, TikTok or Instagram video?**

Ration first reads the post's title, description or caption, including metadata from Supadata. If that written text isn't enough, Supadata pulls native captions, or transcribes the spoken audio when captions aren't there. Gemini then extracts ingredients and steps, and you review the meal before it is saved to Galley.

**What does Supadata do in Ration?**

Supadata is the content layer behind URL import. For videos, it supplies post metadata, native captions and, when needed, a speech-to-text transcript. For recipe websites, it scrapes pages that a plain fetch can't read well. The referral link for this write-up is https://supadata.ai/r/CV6VH62R.

**Does every import come back complete?**

No. The walkthrough in this post came back as Partial: 8 ingredients, 6 missing amounts, and 8 steps, with text from the post description and from captions. That's expected when a video doesn't state every quantity. You review the card, fill in what's missing, and then add the meal to Galley.

**How much does a recipe import cost in Ration?**

A recipe import costs 3 credits, charged when the job is queued. Partial results still count as completed imports, and they are not refunded.
