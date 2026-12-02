const express = require('express');
const { verifyToken, requireRole } = require('../middleware/auth.middleware');
const { getIsConnected, memoryStore } = require('../config/db');
const QuizAttempt = require('../models/QuizAttempt');
const ChatSession = require('../models/ChatSession');
const Message = require('../models/Message');
const User = require('../models/User');

const router = express.Router();

// Strict gate: Must be logged in AND must have role 'teacher' or 'admin'
router.use(verifyToken);
router.use(requireRole('teacher', 'admin'));

router.get('/overview', async (req, res) => {
  try {
    let attempts = [];
    let students = [];
    let sessions = [];
    let messages = [];

    if (getIsConnected()) {
      const [dbAttempts, dbStudents, dbSessions, dbMessages] = await Promise.all([
        QuizAttempt.find().sort({ createdAt: -1 }).lean(),
        User.find({ role: 'student' }).select('name email gradeLevel createdAt updatedAt').sort({ createdAt: -1 }).lean(),
        ChatSession.find().sort({ updatedAt: -1 }).lean(),
        Message.find().select('sessionId sender language createdAt').lean()
      ]);
      attempts = dbAttempts;
      students = dbStudents;
      sessions = dbSessions;
      messages = dbMessages;
    } else {
      attempts = [...memoryStore.attempts].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
      students = memoryStore.users.filter((u) => u.role === 'student');
      sessions = [...memoryStore.sessions].sort(
        (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
      );
      messages = [...memoryStore.messages];
    }

    // Build lookup maps for real relational aggregation
    const studentById = new Map();
    students.forEach((s) => {
      studentById.set(String(s._id), s);
    });

    const msgCountBySession = new Map();
    const userMessages = [];
    const languageCounts = {};

    messages.forEach((m) => {
      const sid = String(m.sessionId);
      msgCountBySession.set(sid, (msgCountBySession.get(sid) || 0) + 1);
      if (m.sender === 'user') {
        userMessages.push(m);
        const lang = (m.language || 'en').toLowerCase();
        languageCounts[lang] = (languageCounts[lang] || 0) + 1;
      }
    });

    // If no messages yet, check session languages
    if (Object.keys(languageCounts).length === 0) {
      sessions.forEach((s) => {
        const lang = (s.language || 'en').toLowerCase();
        languageCounts[lang] = (languageCounts[lang] || 0) + 1;
      });
    }

    // Dynamic active learning hours derived strictly from real database engagement:
    // - Each session contributes actual elapsed span (bounded [0.05h, 2h]) + 0.06h per Q&A + 0.12h per quiz attempt
    let sessionHours = 0;
    sessions.forEach((s) => {
      const start = new Date(s.createdAt).getTime();
      const end = new Date(s.updatedAt || s.createdAt).getTime();
      const diffHours = Math.max(0, (end - start) / 3600000);
      sessionHours += Math.min(diffHours, 2.0);
    });
    const calculatedHours = Number(
      (sessionHours + userMessages.length * 0.06 + attempts.length * 0.12).toFixed(1)
    );

    // Real quiz metrics
    const totalQuizzes = attempts.length;
    const totalScore = attempts.reduce((acc, a) => acc + (Number(a.score) || 0), 0);
    const totalPossible = attempts.reduce((acc, a) => acc + (Number(a.totalQuestions) || 0), 0);
    const avgScorePct = totalPossible > 0 ? Math.round((totalScore / totalPossible) * 100) : 0;

    // Topic breakdown grouped from real QuizAttempts
    const topicStats = {};
    attempts.forEach((a) => {
      const topicName = (a.topic || 'General Topic').trim();
      if (!topicStats[topicName]) {
        topicStats[topicName] = {
          totalAttempts: 0,
          totalScore: 0,
          totalPossible: 0,
          lastAttemptAt: a.createdAt
        };
      }
      topicStats[topicName].totalAttempts += 1;
      topicStats[topicName].totalScore += Number(a.score) || 0;
      topicStats[topicName].totalPossible += Number(a.totalQuestions) || 1;
      if (new Date(a.createdAt) > new Date(topicStats[topicName].lastAttemptAt)) {
        topicStats[topicName].lastAttemptAt = a.createdAt;
      }
    });

    const topicBreakdown = Object.keys(topicStats)
      .map((t) => ({
        topic: t,
        attempts: topicStats[t].totalAttempts,
        averagePct: Math.round(
          (topicStats[t].totalScore / (topicStats[t].totalPossible || 1)) * 100
        ),
        lastAttemptAt: topicStats[t].lastAttemptAt
      }))
      .sort((a, b) => b.attempts - a.attempts);

    // Weak areas frequency map
    const weakAreaCount = {};
    attempts.forEach((a) => {
      if (Array.isArray(a.weakAreas)) {
        a.weakAreas.forEach((w) => {
          const clean = String(w || '').trim();
          if (clean) {
            weakAreaCount[clean] = (weakAreaCount[clean] || 0) + 1;
          }
        });
      }
    });

    const weakAreaDetails = Object.entries(weakAreaCount)
      .map(([area, count]) => ({ area, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    // Language usage breakdown
    const totalLangEvents = Object.values(languageCounts).reduce((a, b) => a + b, 0);
    const languageBreakdown = Object.entries(languageCounts)
      .map(([language, count]) => ({
        language,
        count,
        percentage: totalLangEvents > 0 ? Math.round((count / totalLangEvents) * 100) : 0
      }))
      .sort((a, b) => b.count - a.count);

    // Recent discussions from real ChatSessions
    const recentDiscussions = sessions.slice(0, 10).map((s) => {
      const owner = studentById.get(String(s.userId));
      return {
        id: String(s._id),
        title: s.title || 'Learning Session',
        subject: s.subject || 'General Academic',
        language: s.language || 'en',
        studentName: owner ? owner.name : 'Student',
        messageCount: msgCountBySession.get(String(s._id)) || 0,
        updatedAt: s.updatedAt || s.createdAt
      };
    });

    // Dynamic Student Roster with real per-student metrics
    const studentRoster = students.map((student) => {
      const sid = String(student._id);
      const studentSessions = sessions.filter((s) => String(s.userId) === sid);
      const studentAttempts = attempts.filter((a) => String(a.studentId) === sid);
      const sScore = studentAttempts.reduce((acc, a) => acc + (Number(a.score) || 0), 0);
      const sPossible = studentAttempts.reduce((acc, a) => acc + (Number(a.totalQuestions) || 0), 0);
      const latestActivityDates = [
        student.createdAt,
        ...studentSessions.map((s) => s.updatedAt || s.createdAt),
        ...studentAttempts.map((a) => a.createdAt)
      ]
        .filter(Boolean)
        .map((d) => new Date(d).getTime());

      return {
        id: sid,
        name: student.name,
        email: student.email,
        gradeLevel: student.gradeLevel || 'General Academic',
        sessionsCount: studentSessions.length,
        quizzesTaken: studentAttempts.length,
        avgScorePct: sPossible > 0 ? Math.round((sScore / sPossible) * 100) : null,
        lastActive:
          latestActivityDates.length > 0
            ? new Date(Math.max(...latestActivityDates)).toISOString()
            : student.createdAt
      };
    });

    res.json({
      success: true,
      stats: {
        totalStudents: students.length,
        totalChatSessions: sessions.length,
        totalQuestionsAsked: userMessages.length,
        totalQuizzesTaken: totalQuizzes,
        averageClassScore: avgScorePct,
        activeLearningHours: calculatedHours,
        topicBreakdown,
        weakAreas: weakAreaDetails.map((d) => d.area),
        weakAreaDetails,
        languageBreakdown,
        recentDiscussions,
        studentRoster,
        recentAttempts: attempts.slice(0, 15),
        lastUpdated: new Date().toISOString()
      }
    });
  } catch (err) {
    console.error('Teacher overview error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
