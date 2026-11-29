import mongoose from 'mongoose';

const searchScheduleSchema = new mongoose.Schema({
    key: {
        type: String,
        default: 'global',
        unique: true,
        immutable: true
    },
    enabled: {
        type: Boolean,
        default: false
    },
    daysOfWeek: {
        type: [Number],
        default: [0, 1, 2, 3, 4, 5, 6],
        validate: {
            validator: values =>
                Array.isArray(values) &&
                values.every(day => Number.isInteger(day) && day >= 0 && day <= 6) &&
                new Set(values).size === values.length,
            message: 'روزهای هفته نامعتبر هستند.'
        }
    },
    startTime: {
        type: String,
        default: '09:00',
        match: /^([01]\d|2[0-3]):[0-5]\d$/
    },
    endTime: {
        type: String,
        default: '18:00',
        match: /^([01]\d|2[0-3]):[0-5]\d$/
    },
    timezone: {
        type: String,
        default: 'Asia/Tehran',
        immutable: true
    }
}, {
    timestamps: true
});

export default mongoose.models.SearchSchedule ||
    mongoose.model('SearchSchedule', searchScheduleSchema);