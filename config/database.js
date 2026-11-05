
import mongoose from 'mongoose';

export async function connectDatabase() {
    const uri = process.env.MONGODB_URI;

    if (!uri) {
        throw new Error('MONGODB_URI در فایل .env تعریف نشده است.');
    }

    await mongoose.connect(uri, {
        serverSelectionTimeoutMS: 10000
    });

    console.log('Connected to MongoDB');
}

export async function disconnectDatabase() {
    await mongoose.disconnect();
}
