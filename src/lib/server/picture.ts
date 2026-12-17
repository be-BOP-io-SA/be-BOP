import sharp, { type Metadata } from 'sharp';
import { collections, withTransaction } from '$lib/server/database';
import type { ClientSession } from 'mongodb';
import { error } from '@sveltejs/kit';
import {
	getPrivateS3DownloadLink,
	s3CtiPrefix,
	s3GalleryPrefix,
	s3ProductPrefix,
	s3SchedulePrefix,
	s3SliderPrefix,
	s3TagPrefix,
	getS3Client
} from './s3';
import { PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { runtimeConfig } from '$lib/server/runtime-config';
import * as mimeTypes from 'mime-types';
import type { ImageData, Picture, TagType } from '../types/Picture';
import type { SetRequired } from 'type-fest';

const SVG_RENDER_SIZE = 2048;
// sharp refuses a density outside this range; it bites for SVGs a few pixels or a mile wide.
const MIN_SVG_DENSITY = 1;
const MAX_SVG_DENSITY = 100_000;

/**
 * Uploaded files can be served as is, and an SVG could carry script: an SVG is rendered to a
 * PNG large enough to stay sharp, so that only the PNG is ever stored.
 */
export async function rasterizeIfSvg(upload: Buffer): Promise<Buffer> {
	const { format, width, height } = await sharp(upload)
		.metadata()
		.catch(() => {
			throw error(400, 'Invalid image');
		});

	if (format !== 'svg') {
		return upload;
	}

	if (!width || !height) {
		throw error(400, 'Invalid SVG: no width or height');
	}

	// Sizes read from an SVG are at sharp's default 72 DPI.
	const density = Math.min(
		Math.max((72 * SVG_RENDER_SIZE) / Math.max(width, height), MIN_SVG_DENSITY),
		MAX_SVG_DENSITY
	);

	return sharp(upload, { density })
		.resize(SVG_RENDER_SIZE, SVG_RENDER_SIZE, { fit: 'inside', withoutEnlargement: true })
		.png()
		.toBuffer()
		.catch(() => {
			throw error(400, 'Invalid SVG');
		});
}

/**
 * Upload picture to S3 under different formats, and create a document in db.pictures.
 *
 * You can associate the picture to a product, and you can pass a callback called at the end that if it fails,
 * will cancel everything (remove from DB and S3)
 */
type PictureOptions = {
	productId?: string;
	tag?: { _id: string; type: TagType };
	slider?: { _id: string; url?: string; openNewTab?: boolean };
	galleryId?: string;
	ctiCategorySlug?: string;
	schedule?: {
		_id: string;
		eventSlug: string;
	};
	cb?: (session: ClientSession) => Promise<void>;
};

export async function generatePicture(pictureId: string, opts?: PictureOptions): Promise<void> {
	const pendingPicture = await collections.pendingPictures.findOne({
		_id: pictureId
	});

	if (!pendingPicture) {
		throw error(400, 'Error when uploading picture');
	}

	const resp = await fetch(await getPrivateS3DownloadLink(pendingPicture.storage.original.key));

	if (!resp.ok) {
		throw error(400, 'Error when uploading picture');
	}

	const upload = Buffer.from(await resp.arrayBuffer());

	await getS3Client()
		.deleteObject({
			Key: pendingPicture.storage.original.key,
			Bucket: runtimeConfig.s3.bucket
		})
		.catch();

	await collections.pendingPictures.deleteOne({ _id: pictureId });

	await storePicture({ _id: pictureId, name: pendingPicture.name, upload }, opts);
}

export function pictureMime({
	format,
	compression
}: Partial<Pick<Metadata, 'format' | 'compression'>>): string | false {
	// sharp names AVIF by its HEIF container, which browsers do not display.
	return format === 'heif' && compression === 'av1' ? 'image/avif' : mimeTypes.lookup(format ?? '');
}

/**
 * Same as generatePicture, for a file the server received itself.
 */
export async function storePicture(
	{ _id, name, upload }: { _id: string; name: string; upload: Buffer },
	opts?: PictureOptions
): Promise<void> {
	if (upload.length > 10 * 1024 * 1024) {
		throw error(400, 'Image too big, 10MB max');
	}

	const buffer = await rasterizeIfSvg(upload);
	const image = sharp(buffer);
	const { width, height, format, compression } = await image.metadata();

	if (!width || !height) {
		throw error(400, 'Invalid image: no height or width');
	}

	if (!format) {
		throw error(400, 'Invalid image format');
	}

	const mime = pictureMime({ format, compression });

	if (!mime) {
		throw error(400, 'Invalid image format: ' + format);
	}

	const extension = '.' + mimeTypes.extension(mime);

	const uploadedKeys: string[] = [];

	const pathPrefix = opts?.productId
		? s3ProductPrefix(opts.productId)
		: opts?.tag
		? s3TagPrefix(opts.tag._id)
		: opts?.slider
		? s3SliderPrefix(opts.slider._id)
		: opts?.galleryId
		? s3GalleryPrefix(opts.galleryId)
		: opts?.schedule
		? s3SchedulePrefix(opts.schedule._id)
		: opts?.ctiCategorySlug
		? s3CtiPrefix(opts?.ctiCategorySlug)
		: `pictures/`;

	const path = `${pathPrefix}${_id}${extension}`;

	await getS3Client().send(
		new PutObjectCommand({
			Bucket: runtimeConfig.s3.bucket,
			Key: path,
			Body: buffer,
			ContentType: mime
		})
	);
	uploadedKeys.push(path);

	const original = {
		key: path,
		width,
		height,
		size: buffer.length
	};

	const formats: ImageData[] = [];

	try {
		if (width <= 2048 && height <= 2048) {
			const key = `${pathPrefix}${_id}-${width}x${height}.webp`;
			const buffer = await image.toFormat('webp').toBuffer();
			await getS3Client().send(
				new PutObjectCommand({
					Bucket: runtimeConfig.s3.bucket,
					Key: key,
					Body: buffer,
					ContentType: 'image/webp'
				})
			);

			uploadedKeys.push(key);

			formats.push({
				width,
				height,
				key,
				size: buffer.length
			});
		}

		for (const size of [2048, 1024, 512, 256, 128]) {
			if (width > size || height > size) {
				const buffer = await image
					.resize(width > height ? { width: size } : { height: size })
					.toFormat('webp')
					.toBuffer();

				// Is it possible to get the new width and height as an intermediate step of the above call instead?
				const { width: newWidth, height: newHeight } = await sharp(buffer).metadata();

				if (!newWidth || !newHeight) {
					throw error(500, 'Could not get resized width and height');
				}

				const key = `${pathPrefix}${_id}-${newWidth}x${newHeight}.webp`;
				await getS3Client().send(
					new PutObjectCommand({
						Bucket: runtimeConfig.s3.bucket,
						Key: key,
						Body: buffer,
						ContentType: 'image/webp'
					})
				);

				uploadedKeys.push(key);

				formats.push({
					width: newWidth,
					height: newHeight,
					key,
					size: buffer.length
				});
			}
		}

		await withTransaction(async (session) => {
			await collections.pictures.insertOne(
				{
					_id,
					name,
					storage: {
						original,
						formats
					},
					...(opts?.productId && { productId: opts.productId }),
					...(opts?.galleryId && { galleryId: opts.galleryId }),
					...(opts?.tag && { tag: { _id: opts?.tag._id, type: opts?.tag.type } }),
					...(opts?.slider && {
						slider: {
							_id: opts?.slider._id,
							...(opts.slider.url && { url: opts.slider.url, openNewTab: opts.slider.openNewTab })
						}
					}),
					...(opts?.schedule && {
						schedule: { _id: opts.schedule._id, eventSlug: opts.schedule.eventSlug }
					}),
					...(opts?.ctiCategorySlug && { ctiCategorySlug: opts.ctiCategorySlug }),
					createdAt: new Date(),
					updatedAt: new Date()
				},
				{ session }
			);

			if (opts?.cb) {
				await opts.cb(session);
			}
		});
	} catch (err) {
		// Remove uploaded files
		for (const key of uploadedKeys) {
			getS3Client()
				.send(new DeleteObjectCommand({ Bucket: runtimeConfig.s3.bucket, Key: key }))
				.catch();
		}
		throw err;
	}
}

export async function deletePicture(pictureId: Picture['_id']) {
	const res = await collections.pictures.findOneAndDelete({ _id: pictureId });

	if (!res.value) {
		return;
	}

	for (const format of res.value.storage.formats) {
		await getS3Client()
			.send(new DeleteObjectCommand({ Bucket: runtimeConfig.s3.bucket, Key: format.key }))
			.catch(console.error);
	}

	await getS3Client()
		.send(
			new DeleteObjectCommand({
				Bucket: runtimeConfig.s3.bucket,
				Key: res.value.storage.original.key
			})
		)
		.catch(console.error);
}

export function picturesForProducts(productIds: string[]): Promise<Picture[]> {
	return collections.pictures
		.aggregate<SetRequired<Picture, 'productId'>>([
			{ $match: { productId: { $in: productIds } } },
			{ $sort: { order: 1, createdAt: 1 } },
			{
				$group: {
					_id: '$productId',
					value: { $first: '$$ROOT' }
				}
			},
			{ $replaceRoot: { newRoot: '$value' } }
		])
		.toArray();
}
