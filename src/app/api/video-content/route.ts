
import { db } from "@/db";
import { chapterContentSlides } from "@/db/schema";
import { client } from "@/lib/config";
import { Generate_Video_Prompt } from "@/lib/constant";
import { BlobServiceClient } from "@azure/storage-blob";
import axios from "axios";
import { NextRequest, NextResponse } from "next/server";

// Configuration
const FONADA_URL =
    "https://api.fonada.ai/v1/voice-clone/chunks";

const MAX_CHARS = 5000;

export async function POST(req: NextRequest) {
    try {
        const body = await req.json();
        const { chapter, courseId } = body;

        // Validate input
        if (!chapter || !chapter.chapterId) {
            return NextResponse.json(
                { error: "Chapter data is required" },
                { status: 400 }
            );
        }

        if (!courseId) {
            return NextResponse.json(
                { error: "Course ID is required" },
                { status: 400 }
            );
        }

        // Validate environment variables
        const apiKey = process.env.FONADA_API_KEY;
        const shareId = process.env.FONADA_SHARE_ID;

        if (!apiKey || !shareId) {
            throw new Error(
                "FONADA_API_KEY or FONADA_SHARE_ID is missing"
            );
        }

        // Step 1: Generate video content using OpenAI
        const response = await client.chat.completions.create({
            model: "gpt-5-mini",
            messages: [
                {
                    role: "system",
                    content: Generate_Video_Prompt,
                },
                {
                    role: "user",
                    content: `Chapter Details: ${JSON.stringify(chapter)}`,
                },
            ],
        });

        const rawContent =
            response.choices?.[0]?.message?.content;

        if (!rawContent) {
            throw new Error("Empty response from OpenAI");
        }

        // Step 2: Parse generated JSON
        const cleanedContent = rawContent
            .replace(/```json/gi, "")
            .replace(/```/g, "")
            .trim();

        const videoContentJson = JSON.parse(cleanedContent);

        if (
            !Array.isArray(videoContentJson) ||
            videoContentJson.length === 0
        ) {
            throw new Error(
                "OpenAI returned invalid or empty slide data"
            );
        }

        const audioFileUrls: string[] = [];

        // Step 3: Generate audio for every slide
        for (let i = 0; i < videoContentJson.length; i++) {
            const slide = videoContentJson[i];

            const narration = slide?.narration?.fullText;

            if (
                typeof narration !== "string" ||
                !narration.trim()
            ) {
                throw new Error(
                    `Invalid narration for slide ${i}`
                );
            }

            // Trim narration if it exceeds Fonada's limit
            const safeNarration =
                narration.length > MAX_CHARS
                    ? narration
                        .slice(0, MAX_CHARS)
                        .replace(/\s+\S*$/, "")
                        .trim()
                    : narration.trim();

            if (!safeNarration) {
                throw new Error(
                    `Narration is empty for slide ${i}`
                );
            }

            console.log(
                `Generating audio for slide ${i + 1}/${videoContentJson.length}`
            );

            // Fonada requires multipart/form-data
            const formData = new FormData();

            formData.append("model", "klone_v2_pro");
            formData.append("share_id", shareId);
            formData.append("text", safeNarration);
            formData.append("language", "English");
            formData.append("output_audio_codec", "mp3");

            // Generate audio
            const fondaRes = await axios.post(
                FONADA_URL,
                formData,
                {
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                    },
                    responseType: "arraybuffer",
                    timeout: 120000,
                }
            );

            const audioBuffer = Buffer.from(fondaRes.data);

            if (!audioBuffer.length) {
                throw new Error(
                    `Fonada returned empty audio for slide ${i}`
                );
            }

            // Save audio to Azure Blob Storage
            const fileName = slide.audioFileName;

            if (
                typeof fileName !== "string" ||
                !fileName.trim()
            ) {
                throw new Error(
                    `Invalid audio filename for slide ${i}`
                );
            }

            const audioUrl = await SaveAudioToStorage(
                audioBuffer,
                fileName
            );

            audioFileUrls.push(audioUrl);
        }

        // Step 4: Save slides in database
        await Promise.all(
            videoContentJson.map(async (slide: any, index: number) => {
                return db.insert(chapterContentSlides).values({
                    chapterId: chapter.chapterId,
                    courseId: courseId,
                    slideIndex: slide.slideIndex,
                    slideId: slide.slideId,
                    audioFileName: slide.audioFileName,
                    narration: slide.narration,
                    revelData: slide.revelData,
                    html: slide.html,
                    audioFileUrl: audioFileUrls[index] ?? "",
                }).returning();
            })
        );

        // Step 5: Return slides with audio URLs
        const slidesWithAudio = videoContentJson.map(
            (slide: any, index: number) => ({
                ...slide,
                audioFileUrl: audioFileUrls[index] ?? "",
            })
        );

        return NextResponse.json({
            success: true,
            slides: slidesWithAudio,
        });

    } catch (error) {
        console.error("Video generation error:", error);

        if (axios.isAxiosError(error)) {
            let errorData = error.response?.data;

            if (errorData instanceof ArrayBuffer) {
                errorData = Buffer.from(errorData).toString("utf8");
            }

            if (Buffer.isBuffer(errorData)) {
                errorData = errorData.toString("utf8");
            }

            console.error("Fonada API details:", {
                status: error.response?.status,
                data: errorData,
                message: error.message,
            });

            return NextResponse.json(
                {
                    error: "Fonada audio generation failed",
                    details:
                        typeof errorData === "string"
                            ? errorData
                            : error.message,
                },
                { status: 502 }
            );
        }

        return NextResponse.json(
            {
                error: "Failed to generate video content",
                details:
                    error instanceof Error
                        ? error.message
                        : "Unknown error",
            },
            { status: 500 }
        );
    }
}


// Step 6: Upload audio to Azure Blob Storage
const SaveAudioToStorage = async (
    audioBuffer: Buffer,
    fileName: string
): Promise<string> => {
    const conn =
        process.env.AZURE_STORAGE_CONNECTION_STRING;

    const containerName =
        process.env.AZURE_STORAGE_CONTAINER;

    if (!conn) {
        throw new Error(
            "AZURE_STORAGE_CONNECTION_STRING is not configured"
        );
    }

    if (!containerName) {
        throw new Error(
            "AZURE_STORAGE_CONTAINER is not configured"
        );
    }

    const blobService =
        BlobServiceClient.fromConnectionString(conn);

    const container =
        blobService.getContainerClient(containerName);

    // Ensure .mp3 extension
    const cleanName = fileName
        .replace(/\.mp3$/i, "")
        .replace(/[^a-zA-Z0-9_-]/g, "_");

    const blobName = `${cleanName}.mp3`;

    const blockBlob =
        container.getBlockBlobClient(blobName);

    await blockBlob.uploadData(audioBuffer, {
        blobHTTPHeaders: {
            blobContentType: "audio/mpeg",
            blobCacheControl:
                "public, max-age=32536000, immutable",
        },
    });

    const publicBase =
        process.env.AZURE_STORAGE_PUBLIC_BASE_URL;

    const url = publicBase
        ? `${publicBase.replace(/\/$/, "")}/${container.containerName}/${blobName}`
        : blockBlob.url;

    return url;
};
